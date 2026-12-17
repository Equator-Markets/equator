// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @notice An on-chain USD price feed with the Chainlink aggregator interface (a RedStone push feed on Elysium).
interface IPriceFeed {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
    function decimals() external view returns (uint8);
}

/// @notice A Hyperliquid mark price signed by the Equator keeper. `timestamp == 0` means "not supplied".
struct SignedPrice {
    uint256 price; // USD per whole token, 18 decimals
    uint64 timestamp; // seconds
    bytes signature;
}

/// @title Equator price module
/// @notice USD price of a token for Equator Credit and the Equator Pool, from two sources:
///           - K, a market price signed by the Equator keeper (a Hyperliquid mark);
///           - F, the token's RedStone push answer divided by the RedStone answer of the USD stablecoin the
///             debt is counted in (`usdToken`, USDC), so F is in the same unit as the debt (audit 3 M-17).
///         No Equator contract reads a pool (audit 3 H-01, H-02, M-08, M-15, M-26).
///
///         F is valid while both answers are younger than their feed's `feedMaxAge` and the owner has not turned
///         the token's feed off (`feedOff`, audit 3 M-27). The feeds are read with plain static calls: a revert,
///         no code, a malformed answer, zero, a future time, an old answer, changed decimals or excess gas each
///         read as "no answer" (ZC-L-24, ZC-L-25).
///
///         - Opens (a borrow, a collateral withdrawal with debt, a Credit loan with a liquidation level) need K at
///           most OPEN_KEEPER_AGE old and a valid F. The collateral is valued at the lowest of K, F and a newer
///           keeper price already on chain; the debt at the highest. While F is invalid every open is refused.
///         - Liquidations with K, while F is valid, are triggered at max(K, F) for the collateral and min(K, F)
///           for the debt: neither source can liquidate alone (audit 3 M-05, M-10, M-14, M-16, M-21, M-24,
///           M-25). What the lender is owed is counted at `paLow`, the lower of K and F but at no less than
///           PAY_FLOOR_BPS under the trigger price (audit 3 M-10, H-02, L-13). While F is invalid, a token whose
///           `keeperAlone` switch is on is liquidated at K alone; any other token waits.
///         - Liquidations without K (route B, the keeper-free route): see fallbackAllowed.
/// @dev    Every price is USD per one whole token with 18 decimals.
contract PriceModule is Ownable2Step {
    uint16 public constant BPS = 10_000;
    /// @notice Widest band the owner can set for a token. For a token that is not pegged it is the alert band
    ///         (MIN_DEVIATION_BPS to MAX_DEVIATION_BPS): the keeper holds a move past it and the watcher alerts on a
    ///         K–F gap past it, and no on-chain rule reads it. For a pegged token with a feed it is the depeg band
    ///         (1 to MAX_DEVIATION_BPS, no floor) that `_peg` applies to every read outside a liquidation (ZC-I-17).
    uint16 public constant MAX_DEVIATION_BPS = 500;
    uint16 public constant MIN_DEVIATION_BPS = 100;
    uint64 public constant MAX_KEEPER_AGE = 60; // seconds
    /// @notice Lowest keeperMaxAge the owner can set (ZC-M-25).
    uint64 public constant MIN_KEEPER_AGE = 15;
    /// @notice Oldest keeper price an open accepts (ZC-M-14, M-19). Liquidations accept keeperMaxAge.
    ///         Accepted limit (pre-audit N-04): inside this window an open can still use a price signed just before
    ///         a sudden fall, while F and the keeper's newest price on chain have not moved yet.
    uint64 public constant OPEN_KEEPER_AGE = 15;
    uint64 public constant MAX_KEEPER_AHEAD = 15; // seconds of clock skew tolerated
    /// @notice Two keeper prices used together must be signed within this many seconds of each other (ZC-M-13).
    uint64 public constant PAIR_SKEW = 5;
    /// @notice Most gas one read of a feed is given; past this a read counts as no answer.
    uint256 public constant READ_GAS = 200_000;
    /// @notice The lender's share of a Credit liquidation is counted at no less than this far under the trigger
    ///         price (audit 3 M-10). A fixed constant: a lender who pushes K under F gains at most 1 / 0.95 - 1,
    ///         5.3%, and a borrower who lifts K over F costs the lender nothing up to a 5.26% lift.
    uint16 public constant PAY_FLOOR_BPS = 500;
    /// @notice With no keeper heartbeat for this long, anyone may arm route B of a token.
    uint32 public constant KEEPER_SILENCE = 3 minutes;
    /// @notice Route B opens this long after an arm starts. An arm lapses when no armFallback call comes for
    ///         KEEPER_SILENCE, so after a chain stop longer than that the next call starts a new arm, and a keeper
    ///         that is alive gets ARM_DELAY to land a heartbeat, which clears it (ZC-M-11, audit 3 M-12).
    uint32 public constant ARM_DELAY = 2 minutes;
    /// @notice On route B the token's answer must be at most this old, and dated at or after the start of the
    ///         current arm (audit 3 M-09, M-11, M-12, ZC-M-35). 2 minutes (fix review ZC-M-36, was 10): an answer
    ///         that RedStone has not replaced after a rebound prices the route for a short time only. In a flat
    ///         market the route then waits for the next push.
    uint32 public constant ROUTE_B_MAX_AGE = 2 minutes;
    /// @dev A feed answer above this (USD per token, 18 decimals) is read as no answer (ZC-L-24).
    uint256 internal constant MAX_FEED_PRICE = 1e36;
    uint32 public constant MIN_FEED_AGE = 1 hours;
    /// @notice How long a keeper signer set by setKeeperSigner waits before its price is used alone ("K alone").
    ///         The owner changes the signer at once, so a leaked key is replaced at once; but a signer alone,
    ///         with F invalid, sets the price of a liquidation, so a new one gets that power only after the same
    ///         24 hours the owner's timelock gives every other pricing change. Until then a liquidation of a token
    ///         whose F is invalid waits, as it does for a token with keeperAlone off.
    uint64 public constant SIGNER_WAIT = 24 hours;
    uint32 public constant MAX_FEED_AGE = 2 days;

    struct TokenConfig {
        bool enabled;
        bool keeper; // priced with a keeper-signed market price: true for every token that is not pegged
        uint8 decimals;
        uint16 maxDeviationBps; // alert band (keeper hold, watcher); pegged: the depeg band of its feed
        address feed; // RedStone push feed (USD); required for a token that is not pegged
        uint32 feedMaxAge; // a feed answer older than this many seconds is not used; 0 with no feed
    }

    mapping(address => TokenConfig) internal _cfg;
    /// @notice Tokens priced at a fixed $1 (USD stablecoins). An optional feed acts as a depeg breaker for every
    ///         read outside a liquidation, `getPrices` included: such a read reverts while the feed has no fresh
    ///         answer or its answer is outside the token's band (ZC-I-16).
    mapping(address => bool) public pegged;
    /// @notice The pegged stablecoin whose feed answer divides every F (USDC). Zero: no F, so no opens.
    address public usdToken;
    /// @notice Per-token switches, set only by their own setters (configureToken and disableToken keep them).
    ///         `routeB`: liquidations may go without a keeper price on route B (fallbackAllowed).
    ///         `keeperAlone`: while F is invalid, liquidations use K alone.
    ///         `feedOff`: F is treated as invalid for the token (audit 3 M-27).
    mapping(address => bool) public routeB;
    mapping(address => bool) public keeperAlone;
    mapping(address => bool) public feedOff;
    address public keeperSigner;
    /// @notice Time of the last setKeeperSigner (0: the signer is the one set at deployment). For SIGNER_WAIT after
    ///         it, the signer does not price a liquidation alone: see _riskPrice.
    uint64 public keeperSignerSince;
    uint64 public keeperMaxAge = 30;
    /// @notice Newest keeper heartbeat per token (timestamp of a valid keeper signature), see heartbeat.
    mapping(address => uint64) public lastKeeperAlive;
    /// @notice Keeper price of the newest heartbeat per token: it bounds opens on an older signature.
    mapping(address => uint256) public lastKeeperPrice;
    /// @notice Start of the current arm of route B (armFallback); 0 = not armed. A heartbeat clears it.
    mapping(address => uint64) public fallbackArmedAt;
    /// @notice Time of the latest armFallback call; the arm lapses KEEPER_SILENCE after it. A heartbeat clears it.
    mapping(address => uint64) public lastArmCall;
    /// @dev Decimals + 1 of every token ever configured, kept through a disable (ZC-L-19, L-21).
    mapping(address => uint16) internal _listedDec;
    /// @dev 10 ** (18 - feed decimals) per token with a feed, fixed when the feed is set.
    mapping(address => uint256) internal _feedScale;

    event TokenConfigured(address indexed token, TokenConfig cfg);
    event TokenDisabled(address indexed token);
    event TokenPegged(address indexed token, uint16 maxDeviationBps);
    event UsdTokenSet(address indexed token);
    event RouteBSet(address indexed token, bool on);
    event KeeperAloneSet(address indexed token, bool on);
    event FeedOffSet(address indexed token, bool on);
    event KeeperSignerSet(address signer);
    event KeeperMaxAgeSet(uint64 age);
    event KeeperHeartbeat(address indexed token, uint64 timestamp, uint256 price);
    event FallbackArmed(address indexed token, uint64 opensAt);

    error TokenNotEnabled(address token);
    error NotEnoughSources(address token);
    error BadConfig();
    error BadKeeperSignature();
    error StaleKeeperPrice();
    error ZeroPrice();
    error Depegged(address token);
    error StaleFeed(address token);
    error NoRenounce();

    constructor(address owner_, address keeperSigner_) Ownable(owner_) {
        if (keeperSigner_ == address(0)) revert BadConfig();
        keeperSigner = keeperSigner_;
        emit KeeperSignerSet(keeperSigner_);
    }

    // ---------------------------------------------------------------- reads

    /// @notice Mid prices of two tokens in one call, for display only: $1 for a pegged token, else the mean of K
    ///         and F while F is valid, K alone otherwise. Never used for a risk check. For a pegged token with a
    ///         feed the call reverts (StaleFeed, Depegged) while the feed has no fresh answer or its answer is
    ///         outside the token's band: it is $1 only while its breaker holds (ZC-I-16).
    function getPrices(address a, address b, SignedPrice calldata ka, SignedPrice calldata kb)
        external
        view
        returns (uint256 pa, uint256 pb)
    {
        pa = _midPrice(a, _enabled(a), ka);
        pb = _midPrice(b, _enabled(b), kb);
    }

    /// @notice Prices for risk checks of collateral `a` against debt in `b` (see the contract notice). A pegged
    ///         token is $1 while its feed breaker holds, and can't be the collateral (audit C-01). A token that is
    ///         not pegged needs K, except a liquidation on route B (ZC-H-03). Two keeper prices used together must
    ///         be signed within PAIR_SKEW of each other (ZC-M-13).
    function getRiskPrices(address a, address b, SignedPrice calldata ka, SignedPrice calldata kb, bool liquidation)
        external
        view
        returns (uint256 pa, uint256 pb)
    {
        (pa, pb,) = _riskPrices(a, b, ka, kb, liquidation);
    }

    /// @notice getRiskPrices for a liquidation, plus `paLow`: the price at which what the lender is owed is
    ///         counted in collateral `a`. The liquidation is triggered at `pa`, the higher of K and F. `paLow` is
    ///         the lower of them, but at no less than PAY_FLOOR_BPS under `pa` (audit 3 M-10). With one source
    ///         (route B, or K alone while F is invalid) `paLow` is `pa`.
    function getLiquidationPrices(address a, address b, SignedPrice calldata ka, SignedPrice calldata kb)
        external
        view
        returns (uint256 pa, uint256 pb, uint256 paLow)
    {
        return _riskPrices(a, b, ka, kb, true);
    }

    /// @notice True when a liquidation of `token` may go without a keeper price (route B, audit C-04). It needs the
    ///         token's `routeB` switch on, no keeper heartbeat for KEEPER_SILENCE, an arm that started at least
    ///         ARM_DELAY ago, and an armFallback call in the last KEEPER_SILENCE (the arm lapses without one, so a
    ///         chain stop longer than that starts a new arm: audit 3 M-12). Credit and the Pool pass every keeper
    ///         price they are given on as a heartbeat, which clears the arm (ZC-H-02). The route is priced at F
    ///         alone, and only with a token answer dated at or after the start of the arm and at most
    ///         ROUTE_B_MAX_AGE old (audit 3 M-09, M-11, M-12). A stop shorter than KEEPER_SILENCE, or an arm kept
    ///         alive through the delayed inbox in an outage, can let an answer from before the stop or the outage
    ///         price it while that answer is at most ROUTE_B_MAX_AGE old (audit 3 M-12, ZC-I-04).
    function fallbackAllowed(address token) public view returns (bool) {
        uint64 armed = fallbackArmedAt[token];
        return _cfg[token].enabled && !pegged[token] && routeB[token] && armed != 0
            && block.timestamp >= uint256(armed) + ARM_DELAY
            && block.timestamp <= uint256(lastArmCall[token]) + KEEPER_SILENCE
            && block.timestamp > uint256(lastKeeperAlive[token]) + KEEPER_SILENCE;
    }

    function isEnabled(address token) external view returns (bool) {
        return _cfg[token].enabled;
    }

    function decimalsOf(address token) external view returns (uint8) {
        return _enabled(token).decimals;
    }

    function config(address token) external view returns (TokenConfig memory) {
        return _cfg[token];
    }

    /// @notice Digest the keeper signs (EIP-191 personal message over this struct hash).
    function keeperDigest(address token, uint256 price, uint64 timestamp) public view returns (bytes32) {
        return MessageHashUtils.toEthSignedMessageHash(
            keccak256(abi.encode("EQUATOR_PRICE_V1", block.chainid, address(this), token, price, timestamp))
        );
    }

    /// @notice F for `token` (USD stablecoin units, 18 decimals); 0 while F is invalid.
    function feedPrice(address token) external view returns (uint256 f) {
        TokenConfig memory c = _enabled(token);
        if (pegged[token]) return 0;
        (f,) = _f(token, c);
    }

    /// @notice Keeper heartbeat: record a valid keeper signature for `token` (right signer, at most MAX_KEEPER_AGE
    ///         old, ZC-M-25). Anyone may send one; the keeper does every minute, and Credit and the Pool pass on
    ///         every keeper price they use. It clears route B's arm.
    function heartbeat(address token, SignedPrice calldata k) external {
        _enabled(token);
        if (pegged[token] || k.timestamp == 0) revert BadConfig();
        _keeper(token, k, MAX_KEEPER_AGE);
        if (k.timestamp >= lastKeeperAlive[token]) {
            lastKeeperAlive[token] = k.timestamp;
            lastKeeperPrice[token] = k.price;
        }
        delete fallbackArmedAt[token];
        delete lastArmCall[token];
        emit KeeperHeartbeat(token, k.timestamp, k.price);
    }

    /// @notice Arm route B of `token` after KEEPER_SILENCE without a heartbeat, or keep its arm alive. Anyone may
    ///         call; the watcher calls every minute while the keeper is silent. A call when no arm is stored, or
    ///         more than KEEPER_SILENCE after the previous call, starts a new arm: the route opens ARM_DELAY later
    ///         and counts only answers dated from then on (ZC-M-11, audit 3 M-12).
    function armFallback(address token) external {
        _enabled(token);
        if (pegged[token] || !routeB[token] || block.timestamp <= uint256(lastKeeperAlive[token]) + KEEPER_SILENCE) {
            revert BadConfig();
        }
        if (fallbackArmedAt[token] == 0 || block.timestamp > uint256(lastArmCall[token]) + KEEPER_SILENCE) {
            fallbackArmedAt[token] = uint64(block.timestamp);
            emit FallbackArmed(token, uint64(block.timestamp) + ARM_DELAY);
        }
        lastArmCall[token] = uint64(block.timestamp);
    }

    // ---------------------------------------------------------------- admin

    /// @notice List or re-configure a token that is not pegged. It needs a feed. `maxDeviationBps` is the alert
    ///         band (MIN_DEVIATION_BPS to MAX_DEVIATION_BPS); no on-chain rule reads it. A re-configuration keeps
    ///         the three switches (routeB, keeperAlone, feedOff), the time of the last heartbeat and an armed route
    ///         (pre-audit M-C). A pegged token is not re-listed here: disable it first (ZC-M-21).
    function configureToken(address token, TokenConfig calldata c) external onlyOwner {
        if (token == address(0) || !c.enabled || !c.keeper || c.feed == address(0) || pegged[token]) revert BadConfig();
        if (c.maxDeviationBps < MIN_DEVIATION_BPS || c.maxDeviationBps > MAX_DEVIATION_BPS) revert BadConfig();
        if (c.decimals != IERC20Metadata(token).decimals()) revert BadConfig();
        _fixDecimals(token, c.decimals);
        _setFeed(token, c.feed, c.feedMaxAge);
        bool listed = _cfg[token].enabled;
        _cfg[token] = c;
        // a new token starts with a heartbeat: route B can be armed only after KEEPER_SILENCE without one
        if (!listed) {
            if (lastKeeperAlive[token] < block.timestamp) lastKeeperAlive[token] = uint64(block.timestamp);
            delete fallbackArmedAt[token];
            delete lastArmCall[token];
        }
        emit TokenConfigured(token, c);
    }

    /// @notice Price `token` at exactly $1. With a `feed`, its USD answer is a breaker for everything but
    ///         liquidations (audit C-15): past `maxDeviationBps` of $1, or with no answer newer than
    ///         `feedMaxAge`, opens against it stop, while liquidations go on at $1. `decimals` must be what the
    ///         token reports (ZC-L-21). A token listed as not pegged is not re-listed here: disable it first.
    ///         The `usdToken` keeps a feed: every F is divided by its answer. A missing or over-age `usdToken`
    ///         answer therefore makes F invalid for every token, in liquidations and on route B too: a token with
    ///         "K alone" on is then liquidated at K, any other waits, and route B cannot price (ZC-I-15).
    function configurePegged(address token, uint8 decimals, uint16 maxDeviationBps, address feed, uint32 feedMaxAge)
        external
        onlyOwner
    {
        if (token == address(0) || (_cfg[token].enabled && !pegged[token])) revert BadConfig();
        if (maxDeviationBps == 0 || maxDeviationBps > MAX_DEVIATION_BPS) revert BadConfig();
        if (token == usdToken && feed == address(0)) revert BadConfig();
        if (IERC20Metadata(token).decimals() != decimals) revert BadConfig();
        _fixDecimals(token, decimals);
        _setFeed(token, feed, feedMaxAge);
        TokenConfig memory c = TokenConfig({
            enabled: true,
            keeper: false,
            decimals: decimals,
            maxDeviationBps: maxDeviationBps,
            feed: feed,
            feedMaxAge: feedMaxAge
        });
        _cfg[token] = c;
        pegged[token] = true;
        emit TokenConfigured(token, c);
        emit TokenPegged(token, maxDeviationBps);
    }

    /// @notice Set the pegged stablecoin whose feed answer divides every F (audit 3 M-17). It must be pegged and
    ///         have a feed.
    function setUsdToken(address token) external onlyOwner {
        if (!pegged[token] || _cfg[token].feed == address(0)) revert BadConfig();
        usdToken = token;
        emit UsdTokenSet(token);
    }

    /// @notice Route B switch of a token (fallbackAllowed). Off clears an armed route.
    function setRouteB(address token, bool on) external onlyOwner {
        if (pegged[token]) revert BadConfig();
        routeB[token] = on;
        if (!on) {
            delete fallbackArmedAt[token];
            delete lastArmCall[token];
        }
        emit RouteBSet(token, on);
    }

    /// @notice "K alone" switch of a token: while F is invalid, liquidations use the keeper price alone.
    function setKeeperAlone(address token, bool on) external onlyOwner {
        if (pegged[token]) revert BadConfig();
        keeperAlone[token] = on;
        emit KeeperAloneSet(token, on);
    }

    /// @notice "Feed off" switch of a token (audit 3 M-27): F is treated as invalid for it, so opens stop, route B
    ///         closes, and liquidations use K alone if its keeperAlone switch is on.
    function setFeedOff(address token, bool on) external onlyOwner {
        if (pegged[token]) revert BadConfig();
        feedOff[token] = on;
        emit FeedOffSet(token, on);
    }

    /// @notice Stop pricing `token`: every read of it reverts, Credit liquidations of it included (README M-S).
    ///         The three switches are kept.
    function disableToken(address token) external onlyOwner {
        delete _cfg[token];
        pegged[token] = false;
        delete _feedScale[token];
        delete fallbackArmedAt[token];
        delete lastArmCall[token];
        delete lastKeeperPrice[token];
        if (token == usdToken) delete usdToken;
        emit TokenDisabled(token);
    }

    /// @notice Ownership can't be given up (audit N-04).
    function renounceOwnership() public pure override {
        revert NoRenounce();
    }

    function setKeeperSigner(address s) external onlyOwner {
        if (s == address(0)) revert BadConfig();
        keeperSigner = s;
        keeperSignerSince = uint64(block.timestamp);
        emit KeeperSignerSet(s);
    }

    /// @notice Oldest keeper price a liquidation accepts: MIN_KEEPER_AGE to MAX_KEEPER_AGE seconds.
    function setKeeperMaxAge(uint64 age) external onlyOwner {
        if (age < MIN_KEEPER_AGE || age > MAX_KEEPER_AGE) revert BadConfig();
        keeperMaxAge = age;
        emit KeeperMaxAgeSet(age);
    }

    // ---------------------------------------------------------------- internal

    function _enabled(address token) internal view returns (TokenConfig memory c) {
        c = _cfg[token];
        if (!c.enabled) revert TokenNotEnabled(token);
    }

    function _setFeed(address token, address feed, uint32 maxAge) internal {
        if (feed == address(0)) {
            if (maxAge != 0) revert BadConfig();
            delete _feedScale[token];
            return;
        }
        if (maxAge < MIN_FEED_AGE || maxAge > MAX_FEED_AGE) revert BadConfig();
        uint8 d = IPriceFeed(feed).decimals();
        if (d > 18) revert BadConfig();
        (, int256 answer,,,) = IPriceFeed(feed).latestRoundData();
        if (answer <= 0) revert BadConfig();
        _feedScale[token] = 10 ** (18 - d);
    }

    /// @dev F of a token that is not pegged and the time of its own answer; (0, 0) while F is invalid: the token's
    ///      feed is off, either answer is missing, or there is no usdToken.
    function _f(address token, TokenConfig memory c) internal view returns (uint256 f, uint256 at) {
        if (feedOff[token]) return (0, 0);
        address u = usdToken;
        if (u == address(0)) return (0, 0);
        uint256 ft;
        (ft, at) = _feedAt(token, c);
        if (ft == 0) return (0, 0);
        (uint256 fu,) = _feedAt(u, _cfg[u]);
        if (fu == 0) return (0, 0);
        f = (ft * 1e18) / fu;
        if (f == 0) return (0, 0);
    }

    /// @dev The feed's USD answer (18 decimals) and its time, or (0, 0) when the token has no feed, the feed fails
    ///      in any way, or its answer is not positive, too large, dated in the future or older than feedMaxAge.
    ///      Never reverts (ZC-L-24); changed decimals read as no answer (ZC-L-25).
    function _feedAt(address token, TokenConfig memory c) internal view returns (uint256 price, uint256 at) {
        if (c.feed == address(0)) return (0, 0);
        uint256 scale = _feedScale[token];
        (uint256 n, uint256[5] memory w) = _words(c.feed, IPriceFeed.decimals.selector);
        if (n == 0 || w[0] > 18 || 10 ** (18 - w[0]) != scale) return (0, 0);
        (n, w) = _words(c.feed, IPriceFeed.latestRoundData.selector);
        // w[1] is the answer (a negative one reads as a huge number here), w[3] the time it was updated
        if (n < 5 || w[1] == 0 || w[1] > MAX_FEED_PRICE / scale) return (0, 0);
        if (w[3] > block.timestamp || block.timestamp - w[3] > c.feedMaxAge) return (0, 0);
        return (w[1] * scale, w[3]);
    }

    /// @dev Static call of `target` with no arguments, given at most READ_GAS: the first five words of its answer
    ///      and `n`, the number of whole words it returned (0 when the call failed). Never reverts.
    function _words(address target, bytes4 selector) internal view returns (uint256 n, uint256[5] memory w) {
        assembly ("memory-safe") {
            mstore(0, selector)
            if staticcall(READ_GAS, target, 0, 4, w, 0xa0) { n := div(returndatasize(), 0x20) }
        }
    }

    function _min(uint256 x, uint256 y) internal pure returns (uint256) {
        return x < y ? x : y;
    }

    function _max(uint256 x, uint256 y) internal pure returns (uint256) {
        return x > y ? x : y;
    }

    function _midPrice(address token, TokenConfig memory c, SignedPrice calldata k) internal view returns (uint256) {
        if (pegged[token]) return _peg(token, c, false);
        if (k.timestamp == 0) revert NotEnoughSources(token);
        uint256 kp = _keeper(token, k, keeperMaxAge);
        (uint256 f,) = _f(token, c);
        return f == 0 ? kp : (kp + f) / 2;
    }

    function _riskPrices(address a, address b, SignedPrice calldata ka, SignedPrice calldata kb, bool liq)
        internal
        view
        returns (uint256 pa, uint256 pb, uint256 paLow)
    {
        TokenConfig memory ca = _enabled(a);
        TokenConfig memory cb = _enabled(b);
        // C-01: collateral is never valued at a fixed $1
        if (pegged[a]) revert BadConfig();
        // ZC-M-13: two keeper prices must come from the same moment
        if (ka.timestamp != 0 && kb.timestamp != 0 && !pegged[b]) {
            uint64 d = ka.timestamp > kb.timestamp ? ka.timestamp - kb.timestamp : kb.timestamp - ka.timestamp;
            if (d > PAIR_SKEW) revert StaleKeeperPrice();
        }
        (pa, paLow) = _riskPrice(a, ca, ka, true, liq);
        (pb,) = _riskPrice(b, cb, kb, false, liq);
    }

    /// @dev See the contract notice. `low` is the collateral side, else the debt side. `pay` is the collateral's
    ///      pay price in a liquidation (getLiquidationPrices), `p` otherwise.
    function _riskPrice(address token, TokenConfig memory c, SignedPrice calldata k, bool low, bool liq)
        internal
        view
        returns (uint256 p, uint256 pay)
    {
        if (pegged[token]) {
            p = _peg(token, c, liq);
            return (p, p);
        }
        (uint256 f, uint256 at) = _f(token, c);
        if (k.timestamp == 0) {
            // ZC-H-03: the keeper price is not the caller's to leave out. Only a liquidation goes without one, on
            // route B, at a token answer given since the arm started and at most ROUTE_B_MAX_AGE old
            if (!liq || !fallbackAllowed(token)) revert NotEnoughSources(token);
            if (f == 0 || at < fallbackArmedAt[token] || block.timestamp - at > ROUTE_B_MAX_AGE) {
                revert NotEnoughSources(token);
            }
            return (f, f);
        }
        uint256 kp = _keeper(token, k, liq ? keeperMaxAge : OPEN_KEEPER_AGE);
        if (!liq) {
            // opens need both sources, at the side that refuses: a pushed-down F only lowers what opens for
            if (f == 0) revert StaleFeed(token);
            p = low ? _min(kp, f) : _max(kp, f);
            // ZC-M-14, M-19: a keeper price newer than the caller's that is already on chain bounds it too
            uint256 newer = lastKeeperPrice[token];
            if (newer != 0 && lastKeeperAlive[token] > k.timestamp) p = low ? _min(p, newer) : _max(p, newer);
            return (p, p);
        }
        {
            // ZC-M-30: a keeper price newer than the caller's that is already on chain (the last heartbeat) bounds a
            // liquidation too, on the side that refuses: the collateral is valued no lower than it, the debt no
            // higher. The older signature is not refused (anyone can send a heartbeat, so a refusal would let any
            // caller revert queued liquidations): a liquidation sent with the newest signature is priced as before.
            uint256 newer = lastKeeperPrice[token];
            if (newer != 0 && lastKeeperAlive[token] > k.timestamp) kp = low ? _max(kp, newer) : _min(kp, newer);
        }
        if (f == 0) {
            // F invalid: K alone only where the owner allows it and from a signer that is not new (SIGNER_WAIT),
            // otherwise liquidations of the token wait
            if (!keeperAlone[token] || block.timestamp < uint256(keeperSignerSince) + SIGNER_WAIT) {
                revert StaleFeed(token);
            }
            return (kp, kp);
        }
        if (!low) {
            p = _min(kp, f);
            return (p, p);
        }
        p = _max(kp, f);
        pay = _max(_min(kp, f), p - (p * PAY_FLOOR_BPS) / BPS);
    }

    /// @dev $1 while the token's feed, when it has one, is within its band of $1; a liquidation does not read it.
    ///      Outside a liquidation a feed with no fresh answer stops the read too.
    function _peg(address token, TokenConfig memory c, bool liq) internal view returns (uint256) {
        if (c.feed != address(0) && !liq) {
            (uint256 f,) = _feedAt(token, c);
            if (f == 0) revert StaleFeed(token);
            uint256 diff = f > 1e18 ? f - 1e18 : 1e18 - f;
            if (diff * BPS > uint256(c.maxDeviationBps) * 1e18) revert Depegged(token);
        }
        return 1e18;
    }

    /// @dev The keeper's price: right signer, not zero, at most `maxAge` old and MAX_KEEPER_AHEAD ahead.
    function _keeper(address token, SignedPrice calldata k, uint64 maxAge) internal view returns (uint256) {
        if (k.timestamp > block.timestamp + MAX_KEEPER_AHEAD) revert StaleKeeperPrice();
        if (block.timestamp > k.timestamp && block.timestamp - k.timestamp > maxAge) revert StaleKeeperPrice();
        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(keeperDigest(token, k.price, k.timestamp), k.signature);
        if (err != ECDSA.RecoverError.NoError || signer == address(0) || signer != keeperSigner) {
            revert BadKeeperSignature();
        }
        if (k.price == 0) revert ZeroPrice();
        return k.price;
    }

    /// @dev A token's decimals are set at its first listing and can't change after, a disable included.
    function _fixDecimals(address token, uint8 dec) internal {
        uint16 d = _listedDec[token];
        if (d != 0 && d != uint16(dec) + 1) revert BadConfig();
        _listedDec[token] = uint16(dec) + 1;
    }
}
