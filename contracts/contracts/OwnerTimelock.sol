// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

interface ICreditThresholds {
    function maxThresholdBps(address collToken) external view returns (uint16);
}

interface IPoolMarkets {
    function markets(address coll)
        external
        view
        returns (bool, uint16, uint16, uint16, uint16, uint16, uint8, uint256, uint256, uint256, uint256, uint256, uint64);
}

/// @title OwnerTimelock
/// @notice The owner of the four Equator contracts (PriceModule, EquatorPool, EquatorCredit, EquatorOTC). The team's
///         Safe owns this contract and reaches the four only through it.
///
///         Every call waits DELAY (24 hours) between `schedule` and `execute`, except the calls on the instant list
///         below, which go through `instant` at once. The list is fixed at deployment: this contract has no
///         setter, so the list and the delay can only change by moving the four contracts to another owner, and
///         that move (`transferOwnership` on a target) is not on the list and waits 24 hours itself.
///
///         What waits 24 hours: listing or re-configuring a priced token and its feed, and ending a token's price
///         (PriceModule.configureToken, configurePegged, setUsdToken, disableToken), listing a Pool market or
///         changing its loan-to-value limits or bonus (EquatorPool.setMarket; a call that changes only the cap of
///         a listed market is instant), the settings that decide what borrowers pay and what lenders and LPs earn
///         (EquatorPool.setCurve, setReserve, setMinDebt; EquatorCredit.setFee, setInterestFee;
///         EquatorOTC.setFee), allowing a token in Credit or the OTC (setAllowedTokens(.., true)), raising a
///         threshold-loan limit (EquatorCredit.setThresholdToken to a higher value), moving a target to another
///         owner, and any call that is not on the list.
///
///         What is instant: pause and unpause, the cap of a listed Pool market, delisting and switching off
///         (disableMarket, setAllowedTokens(.., false), setThresholdToken to a lower value,
///         setLiquidationsPaused), the keeper settings (setKeeperSigner, setKeeperMaxAge, setKeeper), the three
///         per-token price switches (setRouteB, setKeeperAlone, setFeedOff, which stop a price at once and are
///         undone at once) and Credit's smallest loan and caps, reallocate and impairMarket.
///
///         A scheduled call is public for 24 hours before it can run (event Scheduled); the owner can cancel it
///         at any time. A call not executed within GRACE of becoming ready expires.
contract OwnerTimelock is Ownable2Step {
    uint256 public constant DELAY = 24 hours;
    uint256 public constant GRACE = 14 days;

    /// @dev instant rules: always; only when the second argument (a bool) is false; only when the second
    ///      argument is below the target's current maxThresholdBps of the first; only when the market of the
    ///      first argument is listed and arguments two to six are its current values (setMarket: the cap alone).
    uint8 internal constant ALWAYS = 1;
    uint8 internal constant OFF_ONLY = 2;
    uint8 internal constant LOWER_ONLY = 3;
    uint8 internal constant CAP_ONLY = 4;

    address public immutable prices;
    address public immutable pool;
    address public immutable credit;
    address public immutable otc;

    /// @notice target => selector => instant rule (0: the call waits DELAY). Written once, in the constructor.
    mapping(address => mapping(bytes4 => uint8)) public instantRule;
    /// @notice id of a scheduled call => the time it can run from (0: not scheduled).
    mapping(bytes32 => uint256) public readyAt;

    event Scheduled(bytes32 indexed id, address indexed target, bytes data, uint256 readyAt);
    event Executed(bytes32 indexed id, address indexed target, bytes data);
    event Cancelled(bytes32 indexed id);
    event Instant(address indexed target, bytes data);

    error BadConfig();
    error NotInstant();
    error AlreadyScheduled();
    error NotScheduled();
    error NotReady(uint256 readyAt);
    error Expired();
    error NoRenounce();

    constructor(address owner_, address prices_, address pool_, address credit_, address otc_) Ownable(owner_) {
        if (prices_ == address(0) || pool_ == address(0) || credit_ == address(0) || otc_ == address(0)) {
            revert BadConfig();
        }
        if (prices_ == pool_ || prices_ == credit_ || prices_ == otc_ || pool_ == credit_ || pool_ == otc_ || credit_ == otc_) {
            revert BadConfig();
        }
        prices = prices_;
        pool = pool_;
        credit = credit_;
        otc = otc_;

        // all four: take the ownership a deployer hands over; pause and unpause where the contract has them
        _rule(prices_, "acceptOwnership()", ALWAYS);
        address[3] memory pausable = [pool_, credit_, otc_];
        for (uint256 i; i < 3; ++i) {
            _rule(pausable[i], "acceptOwnership()", ALWAYS);
            _rule(pausable[i], "pause()", ALWAYS);
            _rule(pausable[i], "unpause()", ALWAYS);
        }

        // PriceModule: the keeper settings and the three switches (disableToken waits: the switches stop a price at once)
        _rule(prices_, "setKeeperSigner(address)", ALWAYS);
        _rule(prices_, "setKeeperMaxAge(uint64)", ALWAYS);
        _rule(prices_, "setRouteB(address,bool)", ALWAYS);
        _rule(prices_, "setKeeperAlone(address,bool)", ALWAYS);
        _rule(prices_, "setFeedOff(address,bool)", ALWAYS);

        // Pool: of setMarket only a new cap for a listed market is instant; the rate curve, the reserve and the
        // smallest debt wait
        _rule(pool_, "setMarket(address,uint16,uint16,uint16,uint16,uint16,uint256)", CAP_ONLY);
        _rule(pool_, "disableMarket(address)", ALWAYS);
        _rule(pool_, "setLiquidationsPaused(address,bool)", ALWAYS);
        _rule(pool_, "reallocate(address,address,uint256)", ALWAYS);
        _rule(pool_, "setKeeper(address,address)", ALWAYS);
        _rule(pool_, "impairMarket(address)", ALWAYS);

        // Credit: delisting and lowering are instant; allowing, raising and the two fees wait
        _rule(credit_, "setAllowedTokens(address[],bool)", OFF_ONLY);
        _rule(credit_, "setThresholdToken(address,uint16)", LOWER_ONLY);
        _rule(credit_, "setMinPrincipal(address,uint256)", ALWAYS);
        _rule(credit_, "setCaps(address,uint256,uint256)", ALWAYS);

        // OTC: delisting is instant; allowing and the fee wait
        _rule(otc_, "setAllowedTokens(address[],bool)", OFF_ONLY);
    }

    // ---------------------------------------------------------------- reads

    function idOf(address target, bytes calldata data) public pure returns (bytes32) {
        return keccak256(abi.encode(target, data));
    }

    /// @notice True when `data` sent to `target` is on the instant list.
    function isInstant(address target, bytes calldata data) public view returns (bool) {
        if (data.length < 4) return false;
        uint8 rule = instantRule[target][bytes4(data[:4])];
        if (rule == ALWAYS) return true;
        if (rule == 0 || data.length < 68) return false;
        if (rule == OFF_ONLY) return _word(data, 1) == 0;
        uint256 first = _word(data, 0);
        if (first > type(uint160).max) return false;
        if (rule == LOWER_ONLY) return _word(data, 1) < ICreditThresholds(target).maxThresholdBps(address(uint160(first)));
        // CAP_ONLY: the market is listed (word 0 of markets()) and its five limits (words 1 to 5) are the call's
        // arguments two to six
        if (data.length < 228) return false;
        (bool ok, bytes memory m) = target.staticcall(abi.encodeCall(IPoolMarkets.markets, (address(uint160(first)))));
        if (!ok || m.length < 192) return false;
        for (uint256 i; i < 6; ++i) {
            uint256 w;
            assembly ("memory-safe") {
                w := mload(add(m, mul(32, add(i, 1))))
            }
            if (w != (i == 0 ? 1 : _word(data, i))) return false;
        }
        return true;
    }

    // ---------------------------------------------------------------- owner

    /// @notice Send a call on the instant list now.
    function instant(address target, bytes calldata data) external onlyOwner returns (bytes memory) {
        if (!isInstant(target, data)) revert NotInstant();
        emit Instant(target, data);
        return _call(target, data);
    }

    /// @notice Announce a call. It can run from DELAY later, for GRACE.
    function schedule(address target, bytes calldata data) external onlyOwner returns (bytes32 id) {
        if (target == address(0) || data.length < 4) revert BadConfig();
        id = idOf(target, data);
        uint256 at = readyAt[id];
        if (at != 0 && block.timestamp <= at + GRACE) revert AlreadyScheduled();
        at = block.timestamp + DELAY;
        readyAt[id] = at;
        emit Scheduled(id, target, data, at);
    }

    /// @notice Run a call announced at least DELAY ago.
    function execute(address target, bytes calldata data) external onlyOwner returns (bytes memory) {
        bytes32 id = idOf(target, data);
        uint256 at = readyAt[id];
        if (at == 0) revert NotScheduled();
        if (block.timestamp < at) revert NotReady(at);
        if (block.timestamp > at + GRACE) revert Expired();
        delete readyAt[id];
        emit Executed(id, target, data);
        return _call(target, data);
    }

    /// @notice Withdraw an announced call.
    function cancel(bytes32 id) external onlyOwner {
        if (readyAt[id] == 0) revert NotScheduled();
        delete readyAt[id];
        emit Cancelled(id);
    }

    /// @notice Ownership can't be given up.
    function renounceOwnership() public pure override {
        revert NoRenounce();
    }

    // ---------------------------------------------------------------- internal

    /// @dev Argument `i` of a call (its 32-byte head word).
    function _word(bytes calldata data, uint256 i) internal pure returns (uint256) {
        return uint256(bytes32(data[4 + 32 * i:36 + 32 * i]));
    }

    function _rule(address target, string memory signature, uint8 rule) internal {
        instantRule[target][bytes4(keccak256(bytes(signature)))] = rule;
    }

    function _call(address target, bytes calldata data) internal returns (bytes memory ret) {
        bool ok;
        (ok, ret) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        if (ret.length == 0 && target.code.length == 0) revert BadConfig();
    }
}
