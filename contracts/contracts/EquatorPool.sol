// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20, IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PriceModule, SignedPrice} from "./PriceModule.sol";

/// @title Equator Pool
/// @notice Pooled USDC lending on Elysium.
///         - Liquidity providers deposit the loan asset (USDC) and hold ERC-4626 vault shares.
///         - Each collateral token is its own isolated market, Morpho-style: the vault allocates USDC to each
///           market up to that market's cap, and each market has its own utilisation (debt / allocated) and
///           its own variable rate from the kinked curve. A crash in one collateral only touches the USDC
///           allocated to that market. Deposits fill markets in order up to their caps; the curator (owner) can
///           move USDC between markets and idle; withdrawals take idle USDC first, then free market liquidity.
///         - 10% of interest is kept as a reserve, split between Equator's fees and the safety fund.
///         - Liquidation is partial: from `liqLtv`, anyone repays debt and takes collateral plus the market's
///           bonus (a per-market setting, 5% to 10%, that does not grow with time: audit 3 L-06, L-07), only as
///           far as bringing the loan back to `targetLtv`. Past `backstopLtv` the Equator keeper may also
///           backstop with its own USDC. The owner can stop a market's liquidations (audit 3 M-13).
///         - Bad debt is covered by the safety fund first, then shared by the vault.
///         Prices come from PriceModule.getRiskPrices. A liquidation is triggered and paid at the higher of the
///         keeper price and the feed: the Pool keeps one price, so a liquidator or the backstop overpays when the
///         feed lags the market (an accepted limit, contracts/README.md).
/// @dev    No upgradeability, no admin path to user funds. Pause blocks new borrows and deposits only:
///         repay, withdraw collateral, withdraw liquidity and liquidations always work.
contract EquatorPool is ERC4626, ReentrancyGuard, Ownable2Step, Pausable {
    using SafeERC20 for IERC20;
    using Math for uint256;

    uint256 public constant BPS = 10_000;
    uint256 public constant RAY = 1e27;
    uint256 public constant YEAR = 365 days;
    uint256 public constant MAX_RATE = 5e27; // 500% APR ceiling on the curve
    uint256 public constant MAX_RESERVE_BPS = 2_000;
    uint256 public constant MAX_LIQ_LTV_BPS = 9_000;
    /// @notice Bounds of a market's liquidation bonus (setMarket).
    uint256 public constant MIN_LIQ_BONUS_BPS = 500;
    uint256 public constant MAX_LIQ_BONUS_BPS = 1_000;
    /// @notice Smallest bonus once the collateral can't pay the full one (audit C-06): the bonus shrinks to the
    ///         collateral's surplus over the debt, but not below this.
    uint256 public constant MIN_BONUS_BPS = 200;
    /// @notice A position whose collateral is worth less than this (USD, 18 decimals) after a liquidation is
    ///         closed: the liquidator takes the dust and pays for what it covers; any debt left is written off.
    ///         A borrow or a collateral withdrawal can't leave collateral worth under DUST_USD / (1 - maxLtv).
    uint256 public constant DUST_USD = 1e18;

    struct Market {
        bool enabled;
        uint16 maxLtvBps; // borrow up to
        uint16 liqLtvBps; // liquidatable from
        uint16 targetLtvBps; // partial liquidation brings the loan back to this
        uint16 backstopLtvBps; // keeper backstop allowed from
        uint16 bonusBps; // liquidation bonus, MIN_LIQ_BONUS_BPS to MAX_LIQ_BONUS_BPS
        uint8 decimals;
        uint256 cap; // max USDC the vault allocates to this market (so also its max debt)
        uint256 debtScaled;
        uint256 collateral; // total posted
        uint256 allocated; // USDC the vault has put in this market, including LP interest earned
        uint256 borrowIndex; // ray, this market's own index
        uint64 lastAccrual;
    }

    struct Position {
        uint256 collateral;
        uint256 debtScaled;
    }

    struct Curve {
        uint64 baseBps; // APR at 0% utilisation
        uint64 kinkRateBps; // APR at the kink
        uint64 maxRateBps; // APR at 100%
        uint64 kinkUtilBps;
    }

    PriceModule public immutable prices;
    uint8 internal immutable _assetDecimals;

    Curve public curve;
    uint256 public reserveBps; // share of interest kept back (default 10%)
    uint256 public safetyShareBps; // share of the reserve that goes to the safety fund
    address public feeRecipient;
    address public keeper; // may backstop-liquidate with its own USDC past a market's backstopLtv
    address public backstopReceiver; // receives collateral taken by the backstop
    /// @notice Smallest debt a borrow can leave open (USDC units). Stops dust positions that clog liquidations.
    uint256 public minDebt;
    /// @notice Newest keeper signature timestamp used per token: an older one is refused, so a caller cannot
    ///         pick whichever recent price suits them.
    mapping(address => uint64) public lastKeeperTs;

    uint256 public protocolFees; // owed to feeRecipient, held in cash
    uint256 public safetyFund; // held in cash, excluded from LP assets

    mapping(address => Market) public markets;
    mapping(address => mapping(address => Position)) public positions; // collateral => borrower => position
    address[] public marketList;

    event MarketSet(address indexed coll, Market m);
    event CurveSet(Curve c);
    event ReserveSet(uint256 reserveBps, uint256 safetyShareBps, address feeRecipient);
    event KeeperSet(address keeper, address backstopReceiver);
    event Accrued(address indexed coll, uint256 index, uint256 interest, uint256 toFees, uint256 toSafety);
    event Reallocated(address indexed from, address indexed to, uint256 amount);
    event CollateralSupplied(address indexed coll, address indexed onBehalf, uint256 amount);
    event CollateralWithdrawn(address indexed coll, address indexed borrower, address to, uint256 amount);
    event Borrowed(address indexed coll, address indexed borrower, address to, uint256 amount);
    event Repaid(address indexed coll, address indexed borrower, address payer, uint256 amount);
    event LiquidationsPausedSet(address indexed coll, bool paused);
    event Liquidated(
        address indexed coll,
        address indexed borrower,
        address indexed liquidator,
        uint256 repaid,
        uint256 seized,
        uint256 bonusBps,
        bool backstop
    );
    event BadDebt(address indexed coll, address indexed borrower, uint256 covered, uint256 socialised);
    event SafetyFunded(address from, uint256 amount);
    event FeesClaimed(uint256 amount);
    event MinDebtSet(uint256 minDebt);
    /// @notice Most markets the vault can hold (ZC-M-27): every deposit and withdrawal walks the whole list.
    uint256 public constant MAX_MARKETS = 30;
    /// @notice Seized collateral that could not be sent (a token that refuses the receiver, or a Pool balance that
    ///         is short) waits here for withdrawClaimable, so a liquidation and its write-off always settle
    ///         (ZC-M-10). `parked` is the total per collateral token.
    mapping(address => mapping(address => uint256)) public claimable;
    mapping(address => uint256) public parked;
    /// @notice Markets whose debt was written off by impairMarket. Their positions stay as they are; what they
    ///         repay later, or a liquidation pays, goes to the safety fund (ZC-M-33).
    mapping(address => bool) public impaired;
    /// @notice Markets whose liquidations the owner has stopped (audit 3 M-13): the Pool's own lever for a
    ///         collateral that freezes the Pool, which leaves Credit's liquidations of the token running.
    mapping(address => bool) public liquidationsPaused;
    event Parked(address indexed to, address indexed coll, uint256 amount);
    event Impaired(address indexed coll, uint256 debt);
    /// @notice A liquidation send of `amount` took `taken` from the Pool's collateral balance (a send tax on
    ///         top): the market was disabled so new collateral can't pay for it (audit ZC-M-05).
    event SendOverdrawn(address indexed coll, uint256 amount, uint256 taken);

    error MarketOff();
    error BadConfig();
    error ZeroAmount();
    error CapExceeded();
    error TooRisky();
    error Healthy();
    error NoLiquidity();
    error NotKeeper();
    error BackstopTooEarly();
    error LiquidationsPaused();
    error BadToken();
    error BelowMinimum();
    error OldKeeperPrice();
    error NoRenounce();
    error Short();

    constructor(IERC20Metadata asset_, PriceModule prices_, address owner_, address feeRecipient_, address keeper_)
        ERC20("Equator Vault Share", "eqVAULT")
        ERC4626(asset_)
        Ownable(owner_)
    {
        prices = prices_;
        _assetDecimals = asset_.decimals();
        // the debt is counted at $1 a unit: the asset is a token PriceModule prices as pegged (ZC-M-21)
        if (!prices_.pegged(address(asset_))) revert BadConfig();
        feeRecipient = feeRecipient_;
        keeper = keeper_;
        backstopReceiver = feeRecipient_;
        reserveBps = 1_000;
        safetyShareBps = 5_000;
        curve = Curve({baseBps: 0, kinkRateBps: 800, maxRateBps: 10_000, kinkUtilBps: 9_000});
        minDebt = 10 ** _assetDecimals; // one whole token until the owner sets another floor (see setMinDebt)
    }

    // ================================================================ interest

    /// @notice Borrow APR (ray, per year) at a given utilisation (bps), for display.
    function rateAt(uint256 utilBps) public view returns (uint256) {
        return _rate((utilBps > BPS ? BPS : utilBps) * RAY / BPS);
    }

    /// @dev Borrow APR (ray, per year) at a utilisation given in ray: the curve at the real ratio, nothing floored
    ///      to whole bps on the way (ZC-M-22).
    function _rate(uint256 u) internal view returns (uint256) {
        Curve memory c = curve;
        uint256 kinkU = (uint256(c.kinkUtilBps) * RAY) / BPS;
        uint256 kinkR = (uint256(c.kinkRateBps) * RAY) / BPS;
        if (u <= kinkU) {
            uint256 baseR = (uint256(c.baseBps) * RAY) / BPS;
            return baseR + (kinkR - baseR).mulDiv(u, kinkU);
        }
        return kinkR + ((uint256(c.maxRateBps) * RAY) / BPS - kinkR).mulDiv(u - kinkU, RAY - kinkU);
    }

    /// @dev Utilisation in ray, at most RAY.
    function _utilRay(uint256 debt, uint256 allocated) internal pure returns (uint256) {
        if (debt == 0) return 0;
        if (allocated <= debt) return RAY;
        return debt.mulDiv(RAY, allocated);
    }

    /// @notice Utilisation of one market: its debt over the USDC allocated to it (bps).
    function utilisationBps(address coll) public view returns (uint256) {
        (Market memory m,,) = _pendingMarket(coll);
        return (_utilRay(m.debtScaled.mulDiv(m.borrowIndex, RAY), m.allocated) * BPS) / RAY;
    }

    /// @notice Borrow APR of one market (ray, per year).
    function borrowRate(address coll) external view returns (uint256) {
        (Market memory m,,) = _pendingMarket(coll);
        return _rate(_utilRay(m.debtScaled.mulDiv(m.borrowIndex, RAY), m.allocated));
    }

    /// @dev A market as of now, accrued in memory, plus the reserve split of the interest since its last accrual.
    function _pendingMarket(address coll) internal view returns (Market memory m, uint256 toFees, uint256 toSafety) {
        m = markets[coll];
        if (m.borrowIndex == 0) m.borrowIndex = RAY;
        uint256 dt = block.timestamp - m.lastAccrual;
        if (dt == 0 || m.debtScaled == 0 || m.lastAccrual == 0) return (m, 0, 0);
        uint256 debt = m.debtScaled.mulDiv(m.borrowIndex, RAY);
        uint256 growth = (_rate(_utilRay(debt, m.allocated)) * dt) / YEAR; // ray
        m.borrowIndex = m.borrowIndex + m.borrowIndex.mulDiv(growth, RAY);
        uint256 interest = m.debtScaled.mulDiv(m.borrowIndex, RAY) - debt;
        uint256 reserve = (interest * reserveBps) / BPS;
        toSafety = (reserve * safetyShareBps) / BPS;
        toFees = reserve - toSafety;
        m.allocated += interest - reserve; // LPs' share of the interest stays in the market
    }

    /// @notice Accrue one market's interest. Nothing is written for a token that is not a market: a market's
    ///         clock starts when the owner lists it (setMarket), and only there (ZC-H-06).
    function accrue(address coll) public {
        Market storage s_ = markets[coll];
        uint64 at = s_.lastAccrual;
        if (at == 0 || at == block.timestamp) return;
        uint256 old = s_.borrowIndex == 0 ? RAY : s_.borrowIndex;
        (Market memory m, uint256 toFees, uint256 toSafety) = _pendingMarket(coll);
        s_.borrowIndex = m.borrowIndex;
        s_.allocated = m.allocated;
        s_.lastAccrual = uint64(block.timestamp);
        if (m.borrowIndex == old) return;
        protocolFees += toFees;
        safetyFund += toSafety;
        emit Accrued(coll, m.borrowIndex, m.debtScaled.mulDiv(m.borrowIndex - old, RAY), toFees, toSafety);
    }

    /// @notice Accrue every market.
    function accrueAll() public {
        for (uint256 i; i < marketList.length; ++i) accrue(marketList[i]);
    }

    // ================================================================ vault (LP side)

    /// @dev USDC in the contract not reserved for fees or the safety fund.
    function _cash() internal view returns (uint256) {
        uint256 bal = _bal(asset());
        uint256 reserved = protocolFees + safetyFund;
        return bal > reserved ? bal - reserved : 0;
    }

    /// @dev Totals across markets as of now: allocated, debt, and reserve not yet written.
    function _totals() internal view returns (uint256 alloc, uint256 debt, uint256 reservePending) {
        for (uint256 i; i < marketList.length; ++i) {
            (Market memory m, uint256 f, uint256 sf) = _pendingMarket(marketList[i]);
            alloc += m.allocated;
            debt += m.debtScaled.mulDiv(m.borrowIndex, RAY);
            reservePending += f + sf;
        }
    }

    /// @notice LP USDC not allocated to any market.
    function idle() public view returns (uint256) {
        (uint256 have, uint256 out) = _books();
        return have > out ? have - out : 0;
    }

    /// @dev What the vault has (cash plus debt owed to it) against what is spoken for (fees, safety fund, reserve
    ///      not yet written, market allocations).
    function _books() internal view returns (uint256 have, uint256 out) {
        (uint256 alloc, uint256 debt, uint256 rp) = _totals();
        have = _bal(asset()) + debt;
        out = protocolFees + safetyFund + rp + alloc;
    }

    /// @dev Free (unborrowed) USDC in a market, as stored (call after accrue).
    function _free(Market storage m) internal view returns (uint256) {
        uint256 debt = m.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
        return m.allocated > debt ? m.allocated - debt : 0;
    }

    function totalAssets() public view override returns (uint256) {
        (uint256 alloc,,) = _totals();
        return idle() + alloc;
    }

    function totalDebt() public view returns (uint256 debt) {
        (, debt,) = _totals();
    }

    /// @notice USDC LPs can withdraw right now: idle plus free market liquidity, limited by cash on hand.
    function availableLiquidity() public view returns (uint256) {
        uint256 free = idle();
        uint256 pending; // fees and safety-fund share the next accrual sets aside: not the LPs' cash
        for (uint256 i; i < marketList.length; ++i) {
            (Market memory m, uint256 f, uint256 sf) = _pendingMarket(marketList[i]);
            uint256 d = m.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
            if (m.allocated > d) free += m.allocated - d;
            pending += f + sf;
        }
        uint256 cash = _cash();
        return Math.min(free, cash > pending ? cash - pending : 0);
    }

    function maxDeposit(address) public view override returns (uint256) {
        return paused() ? 0 : type(uint256).max;
    }

    function maxMint(address) public view override returns (uint256) {
        return paused() ? 0 : type(uint256).max;
    }

    function maxWithdraw(address owner_) public view override returns (uint256) {
        return Math.min(super.maxWithdraw(owner_), availableLiquidity());
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        uint256 cashShares = _convertToShares(availableLiquidity(), Math.Rounding.Floor);
        return Math.min(balanceOf(owner_), cashShares);
    }

    function deposit(uint256 assets, address receiver) public override nonReentrant returns (uint256 shares) {
        accrueAll();
        shares = super.deposit(assets, receiver);
        _fillMarkets();
    }

    function mint(uint256 shares, address receiver) public override nonReentrant returns (uint256 assets) {
        accrueAll();
        assets = super.mint(shares, receiver);
        _fillMarkets();
    }

    function withdraw(uint256 assets, address receiver, address owner_) public override nonReentrant returns (uint256) {
        accrueAll();
        _freeUp(assets);
        return super.withdraw(assets, receiver, owner_);
    }

    function redeem(uint256 shares, address receiver, address owner_) public override nonReentrant returns (uint256) {
        accrueAll();
        _freeUp(previewRedeem(shares));
        return super.redeem(shares, receiver, owner_);
    }

    /// @dev Spread idle USDC over the enabled markets in proportion to the room left under each cap, so every
    ///      market gets liquidity (the curator can rebalance with `reallocate`).
    function _fillMarkets() internal {
        uint256 left = idle();
        if (left == 0) return;
        uint256 room;
        for (uint256 i; i < marketList.length; ++i) {
            Market storage m = markets[marketList[i]];
            if (m.enabled && m.allocated < m.cap) room += m.cap - m.allocated;
        }
        if (room == 0) return;
        uint256 total = Math.min(left, room);
        uint256 given;
        uint256 last = type(uint256).max;
        for (uint256 i; i < marketList.length; ++i) {
            Market storage m = markets[marketList[i]];
            if (!m.enabled || m.allocated >= m.cap) continue;
            uint256 add = total.mulDiv(m.cap - m.allocated, room);
            m.allocated += add;
            given += add;
            last = i;
            if (add != 0) emit Reallocated(address(0), marketList[i], add);
        }
        // rounding dust to the last market with room
        if (given < total && last != type(uint256).max) {
            Market storage m = markets[marketList[last]];
            uint256 dust = Math.min(total - given, m.cap - m.allocated);
            m.allocated += dust;
        }
    }

    /// @dev Make `assets` idle for a withdrawal: idle first, then free liquidity from every market in
    ///      proportion to what each has free, so a deposit and withdrawal can't drain one market on purpose.
    function _freeUp(uint256 assets) internal {
        uint256 have = idle();
        if (have < assets) {
            uint256 need = assets - have;
            uint256 n = marketList.length;
            uint256[] memory free = new uint256[](n);
            uint256 totalFree;
            for (uint256 i; i < n; ++i) {
                free[i] = _free(markets[marketList[i]]);
                totalFree += free[i];
            }
            if (totalFree < need) revert NoLiquidity();
            uint256 taken;
            for (uint256 i; i < n; ++i) {
                uint256 take = need.mulDiv(free[i], totalFree, Math.Rounding.Ceil);
                if (take > free[i]) take = free[i];
                if (take > need - taken) take = need - taken;
                if (take == 0) continue;
                markets[marketList[i]].allocated -= take;
                taken += take;
                emit Reallocated(marketList[i], address(0), take);
            }
            have += taken;
        }
        if (have < assets || _cash() < assets) revert NoLiquidity();
    }

    /// @dev Virtual shares/assets offset against the first-depositor inflation attack.
    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    // ================================================================ borrower side

    function supplyCollateral(address coll, uint256 amount, address onBehalf) external nonReentrant whenNotPaused {
        Market storage m = _market(coll);
        if (amount == 0) revert ZeroAmount();
        _pullExact(coll, msg.sender, amount);
        positions[coll][onBehalf].collateral += amount;
        m.collateral += amount;
        emit CollateralSupplied(coll, onBehalf, amount);
    }

    /// @notice Withdraw collateral. With debt open, the loan must stay within max LTV at the current price.
    function withdrawCollateral(address coll, uint256 amount, address to, SignedPrice calldata kc, SignedPrice calldata kl)
        external
        nonReentrant
    {
        Market storage m = markets[coll];
        Position storage p = positions[coll][msg.sender];
        if (amount == 0) revert ZeroAmount();
        accrue(coll);
        p.collateral -= amount; // reverts on underflow
        m.collateral -= amount;
        if (p.debtScaled != 0) _checkOpen(coll, m, p, kc, kl);
        // ZC-M-05: no more than `amount` leaves, or a send tax on top would be paid from other positions'
        // collateral. A send that debits the Pool less harms nobody and is let through (ZC-M-07).
        _send(coll, to, amount);
        emit CollateralWithdrawn(coll, msg.sender, to, amount);
    }

    function borrow(address coll, uint256 amount, address to, SignedPrice calldata kc, SignedPrice calldata kl)
        external
        nonReentrant
        whenNotPaused
    {
        Market storage m = _market(coll);
        if (amount == 0) revert ZeroAmount();
        accrue(coll);
        uint256 scaled = amount.mulDiv(RAY, m.borrowIndex, Math.Rounding.Ceil);
        if ((m.debtScaled + scaled).mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil) > m.cap) revert CapExceeded();
        if (amount > _free(m) || amount > _cash()) revert NoLiquidity(); // only this market's allocated USDC
        Position storage p = positions[coll][msg.sender];
        p.debtScaled += scaled;
        m.debtScaled += scaled;
        if (p.debtScaled.mulDiv(m.borrowIndex, RAY) < minDebt) revert BelowMinimum();
        _checkOpen(coll, m, p, kc, kl);
        IERC20(asset()).safeTransfer(to, amount);
        emit Borrowed(coll, msg.sender, to, amount);
    }

    /// @notice Repay debt; `amount = type(uint256).max` repays all of it. Never needs a price. A partial repay
    ///         must leave at least `minDebt` open.
    function repay(address coll, uint256 amount, address onBehalf) external nonReentrant returns (uint256 paid) {
        accrue(coll);
        Market storage m = markets[coll];
        Position storage p = positions[coll][onBehalf];
        uint256 owed = p.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
        paid = amount > owed ? owed : amount;
        if (paid == 0) revert ZeroAmount();
        // a partial repay may not leave less than minDebt open (audit C-11, C-26): pay it all, or leave the floor
        if (paid != owed && owed >= minDebt && owed - paid < minDebt) revert BelowMinimum();
        uint256 scaled = paid == owed ? p.debtScaled : paid.mulDiv(RAY, m.borrowIndex);
        _pullExact(asset(), msg.sender, paid);
        _recovered(coll, paid);
        _reduceDebt(m, p, scaled);
        emit Repaid(coll, onBehalf, msg.sender, paid);
    }

    // ================================================================ liquidation

    /// @notice Liquidation bonus of a market (setMarket): fixed, it does not grow with time (audit 3 L-06, L-07).
    function bonusBps(address coll) public view returns (uint256) {
        return markets[coll].bonusBps;
    }

    /// @notice Liquidate part of a loan at or above `liqLtv`. Repays up to `maxRepay` of debt, capped at the
    ///         amount that brings the loan back to `targetLtv` (or all of it if the loan can't get back).
    function liquidate(
        address coll,
        address borrower,
        uint256 maxRepay,
        SignedPrice calldata kc,
        SignedPrice calldata kl
    ) external nonReentrant returns (uint256 repaid, uint256 seized) {
        return _liquidate(coll, borrower, maxRepay, kc, kl, false);
    }

    /// @notice Keeper-only: liquidate with the keeper's own USDC a loan past `backstopLtv`. The keeper pays like
    ///         any liquidator and receives the collateral.
    ///         The safety fund is never used here: it only covers bad debt.
    function backstopLiquidate(
        address coll,
        address borrower,
        uint256 maxRepay,
        SignedPrice calldata kc,
        SignedPrice calldata kl
    ) external nonReentrant returns (uint256 repaid, uint256 seized) {
        if (msg.sender != keeper) revert NotKeeper();
        return _liquidate(coll, borrower, maxRepay, kc, kl, true);
    }

    struct Liq {
        uint256 pc;
        uint256 pl;
        uint256 debt;
        uint256 debtUsd;
        uint256 collUsd;
        uint256 bonus;
        uint256 repaid;
        uint256 seized;
    }

    function _liquidate(
        address coll,
        address borrower,
        uint256 maxRepay,
        SignedPrice calldata kc,
        SignedPrice calldata kl,
        bool backstop
    ) internal returns (uint256, uint256) {
        accrue(coll);
        Market storage m = markets[coll];
        Position storage p = positions[coll][borrower];
        if (p.debtScaled == 0) revert Healthy();
        if (liquidationsPaused[coll]) revert LiquidationsPaused();
        Liq memory q;
        (q.pc, q.pl) = _prices(coll, kc, kl, true);
        q.debt = p.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
        q.debtUsd = q.debt.mulDiv(q.pl, 10 ** _assetDecimals, Math.Rounding.Ceil);
        q.collUsd = p.collateral.mulDiv(q.pc, 10 ** m.decimals);
        uint256 ltv = q.collUsd == 0 ? type(uint256).max : q.debtUsd.mulDiv(BPS, q.collUsd, Math.Rounding.Ceil);
        if (ltv < m.liqLtvBps || q.debtUsd * BPS <= uint256(m.targetLtvBps) * q.collUsd) revert Healthy();
        if (backstop && ltv < m.backstopLtvBps) revert BackstopTooEarly();
        q.bonus = m.bonusBps;
        // C-06: past LTV 1/(1+bonus) the collateral can't pay the debt plus the full bonus. The bonus then shrinks
        // to the collateral's surplus over the debt, so LPs don't fund it (beyond MIN_BONUS_BPS, see below).
        // It never goes below MIN_BONUS_BPS, so an underwater loan is still worth closing (as in Aave and Morpho,
        // a loan nobody liquidates only sinks further).
        if (q.collUsd * BPS < q.debtUsd * (BPS + q.bonus)) {
            uint256 surplus = q.collUsd > q.debtUsd ? ((q.collUsd - q.debtUsd) * BPS) / q.debtUsd : 0;
            q.bonus = surplus > MIN_BONUS_BPS ? surplus : MIN_BONUS_BPS;
        }
        if (q.collUsd < DUST_USD) {
            // only dust is left: hand it over and charge what it covers (C-11); the rest is written off below
            q.seized = p.collateral;
            q.repaid = Math.min(Math.min(q.debt, maxRepay), _covers(q, m, p.collateral));
        } else {
            _amounts(q, m, p.collateral, maxRepay, false);
            // a liquidation doesn't leave less than minDebt open when maxRepay allows repaying it all (C-26). When it
            // doesn't (a backstop with a smaller budget), the partial liquidation stands: the dust rules below and the
            // charged dust branch keep a small remainder from being written off for free.
            if (q.repaid < q.debt && q.debt - q.repaid < minDebt && q.debt <= maxRepay) {
                _amounts(q, m, p.collateral, maxRepay, true);
            }
            // a liquidation may not leave dust behind: if what remains is worth under DUST_USD, it goes too, and
            // the liquidator pays for what it covers (C-11), within maxRepay
            uint256 rest = p.collateral - q.seized;
            if (rest != 0 && q.repaid < q.debt && rest.mulDiv(q.pc, 10 ** m.decimals) < DUST_USD) {
                q.seized = p.collateral;
                q.repaid = Math.min(Math.min(q.debt, maxRepay), q.repaid + _covers(q, m, rest));
            }
        }
        // ZC-M-32: nobody is charged for collateral the Pool does not hold. A liquidation takes at most what the
        // balance can deliver; what a short market can't deliver is the owner's to write off (impairMarket)
        if (_bal(coll) < q.seized) revert Short();
        if (q.repaid != 0) _pullExact(asset(), msg.sender, q.repaid);
        _recovered(coll, q.repaid);
        _reduceDebt(m, p, q.repaid >= q.debt ? p.debtScaled : q.repaid.mulDiv(RAY, m.borrowIndex));
        p.collateral -= q.seized;
        m.collateral -= q.seized;

        // no collateral left but debt remains: bad debt, safety fund first, then a loss to this market's
        // allocation, and past that to the rest of the vault (shared by LPs through the share price)
        if (p.collateral == 0 && p.debtScaled != 0) {
            uint256 left = p.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
            _reduceDebt(m, p, p.debtScaled);
            // an impaired market's debt was written off as a whole already
            if (!impaired[coll]) _writeOff(coll, borrower, m, left);
        }

        // A liquidation must not be blocked (bad debt would pile up). A send that took more than `seized` from the
        // shared balance stops new collateral and borrows in this market instead of reverting (ZC-M-05), and a
        // send the token refuses is parked for the receiver: the repayment, the seizure and the write-off above
        // stand either way (ZC-M-10).
        uint256 taken = _sendOrPark(coll, backstop ? backstopReceiver : msg.sender, q.seized);
        if (taken > q.seized && m.enabled) {
            m.enabled = false;
            emit SendOverdrawn(coll, q.seized, taken);
        }
        emit Liquidated(coll, borrower, msg.sender, q.repaid, q.seized, q.bonus, backstop);
        return (q.repaid, q.seized);
    }

    /// @dev Repay that lands the loan on target: (D - r) / (C - r(1+b)) = T  =>  r = (D - T C) / (1 - T (1+b)).
    ///      If the collateral can't cover the debt plus bonus, or `full` is set, the whole debt is repaid (the
    ///      bonus was already cut to the surplus, so the collateral covers the debt whenever it is worth more).
    function _amounts(Liq memory q, Market storage m, uint256 collateral, uint256 maxRepay, bool full) internal view {
        uint256 t = m.targetLtvBps;
        uint256 repayUsd;
        if (full || q.collUsd.mulDiv(BPS, BPS + q.bonus) <= q.debtUsd) {
            repayUsd = q.debtUsd;
        } else {
            uint256 denom = BPS * BPS - t * (BPS + q.bonus); // > 0: target < 90%, bonus <= 10%
            repayUsd = (q.debtUsd * BPS - t * q.collUsd).mulDiv(BPS, denom, Math.Rounding.Ceil);
        }
        q.repaid = repayUsd >= q.debtUsd ? q.debt : repayUsd.mulDiv(10 ** _assetDecimals, q.pl, Math.Rounding.Ceil);
        if (q.repaid > q.debt) q.repaid = q.debt;
        if (q.repaid > maxRepay) q.repaid = maxRepay;
        if (q.repaid == 0) revert ZeroAmount();

        uint256 seizeUsd = q.repaid.mulDiv(q.pl, 10 ** _assetDecimals).mulDiv(BPS + q.bonus, BPS);
        q.seized = seizeUsd.mulDiv(10 ** m.decimals, q.pc);
        if (q.seized > collateral) {
            q.seized = collateral; // collateral runs out: only take the debt it actually covers
            uint256 covers = _covers(q, m, collateral);
            if (covers < q.repaid) q.repaid = covers;
        } else {
            // Collateral is taken in whole units. The liquidator pays for the units it gets, not for the fraction
            // of a unit the rounding dropped (ZC-M-24): for a token with fine units this changes nothing.
            uint256 cost = _cost(q, m, q.seized);
            if (cost < q.repaid) q.repaid = cost;
        }
        if (q.repaid == 0 || q.seized == 0) revert ZeroAmount();
    }

    /// @dev USDC that `amount` of collateral costs at the liquidation's prices and bonus (rounded up).
    function _cost(Liq memory q, Market storage m, uint256 amount) internal view returns (uint256) {
        return amount.mulDiv(q.pc, 10 ** m.decimals, Math.Rounding.Ceil).mulDiv(BPS, BPS + q.bonus, Math.Rounding.Ceil)
            .mulDiv(10 ** _assetDecimals, q.pl, Math.Rounding.Ceil);
    }

    /// @dev USDC that `amount` of collateral covers at the liquidation's prices and bonus (rounded down).
    function _covers(Liq memory q, Market storage m, uint256 amount) internal view returns (uint256) {
        return amount.mulDiv(q.pc, 10 ** m.decimals).mulDiv(BPS, BPS + q.bonus).mulDiv(10 ** _assetDecimals, q.pl);
    }

    // ================================================================ views

    function debtOf(address coll, address borrower) external view returns (uint256) {
        (Market memory m,,) = _pendingMarket(coll);
        return positions[coll][borrower].debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
    }

    function marketDebt(address coll) external view returns (uint256) {
        (Market memory m,,) = _pendingMarket(coll);
        return m.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
    }

    /// @notice USDC allocated to a market, including interest earned for LPs.
    function marketAllocated(address coll) external view returns (uint256) {
        (Market memory m,,) = _pendingMarket(coll);
        return m.allocated;
    }

    function marketCount() external view returns (uint256) {
        return marketList.length;
    }

    // ================================================================ admin (curator)

    function setMarket(
        address coll,
        uint16 maxLtv,
        uint16 liqLtv,
        uint16 targetLtv,
        uint16 backstopLtv,
        uint16 bonus,
        uint256 cap
    ) external onlyOwner {
        if (coll == asset() || coll == address(0)) revert BadToken();
        if (!(targetLtv < liqLtv && maxLtv < liqLtv && liqLtv < backstopLtv && liqLtv <= MAX_LIQ_LTV_BPS)) revert BadConfig();
        if (backstopLtv >= BPS || bonus < MIN_LIQ_BONUS_BPS || bonus > MAX_LIQ_BONUS_BPS) revert BadConfig();
        if (!prices.isEnabled(coll) || prices.pegged(coll) || impaired[coll]) revert BadConfig();
        accrueAll(); // before any rate input changes, so no market is re-rated retroactively
        Market storage m = markets[coll];
        // C-01: open loans can't be made liquidatable at once: liqLtv and backstopLtv only go up while debt is open
        if (m.debtScaled != 0 && (liqLtv < m.liqLtvBps || backstopLtv < m.backstopLtvBps)) revert BadConfig();
        // lastAccrual is written here and in accrue of a listed market only, so 0 means "never listed" and every
        // enabled market is in marketList exactly once (ZC-H-06)
        if (m.lastAccrual == 0) {
            if (marketList.length >= MAX_MARKETS) revert BadConfig();
            // Collateral is seized in whole units: one unit must be small change, or a liquidation could not take
            // a fair amount (ZC-M-24). Checked at the feed's price on first listing only, so a feed outage can't
            // block a later change of an existing market (its LTVs, cap, bonus, or a re-enable)
            uint256 f = prices.feedPrice(coll);
            if (f == 0 || f / 10 ** prices.decimalsOf(coll) > DUST_USD / 100) revert BadConfig();
            marketList.push(coll);
            m.borrowIndex = RAY;
            m.lastAccrual = uint64(block.timestamp);
        }
        m.enabled = true;
        m.maxLtvBps = maxLtv;
        m.liqLtvBps = liqLtv;
        m.targetLtvBps = targetLtv;
        m.backstopLtvBps = backstopLtv;
        m.bonusBps = bonus;
        m.decimals = prices.decimalsOf(coll); // the scale PriceModule prices it in, not a live decimals() (ZC-L-19)
        m.cap = cap;
        _emitMarket(coll);
        _fillMarkets();
    }

    /// @notice Curator: move USDC between idle (address(0)) and markets. Only free (unborrowed) USDC can leave
    ///         a market, and a market can't be allocated past its cap.
    function reallocate(address from, address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0 || from == to) revert ZeroAmount();
        accrueAll();
        if (from == address(0)) {
            if (amount > idle()) revert NoLiquidity();
        } else {
            Market storage f = markets[from];
            if (amount > _free(f)) revert NoLiquidity();
            f.allocated -= amount;
        }
        if (to != address(0)) {
            Market storage t = markets[to];
            if (!t.enabled) revert MarketOff();
            if (t.allocated + amount > t.cap) revert CapExceeded();
            t.allocated += amount;
        }
        emit Reallocated(from, to, amount);
    }

    /// @notice Stop or restart a market's liquidations (audit 3 M-13). For a collateral that freezes the Pool:
    ///         unlike PriceModule.disableToken, it leaves Credit's liquidations of the token running.
    function setLiquidationsPaused(address coll, bool paused_) external onlyOwner {
        liquidationsPaused[coll] = paused_;
        emit LiquidationsPausedSet(coll, paused_);
    }

    /// @notice Stop new collateral and borrows in a market. Repay, withdraw and liquidate keep working.
    function disableMarket(address coll) external onlyOwner {
        markets[coll].enabled = false;
        _emitMarket(coll);
    }

    function _emitMarket(address coll) internal {
        emit MarketSet(coll, markets[coll]);
    }

    function setCurve(Curve calldata c) external onlyOwner {
        if (c.kinkUtilBps == 0 || c.kinkUtilBps >= BPS) revert BadConfig();
        if (!(c.baseBps <= c.kinkRateBps && c.kinkRateBps <= c.maxRateBps)) revert BadConfig();
        if ((uint256(c.maxRateBps) * RAY) / BPS > MAX_RATE) revert BadConfig();
        accrueAll();
        curve = c;
        emit CurveSet(c);
    }

    function setReserve(uint256 reserveBps_, uint256 safetyShareBps_, address feeRecipient_) external onlyOwner {
        if (reserveBps_ > MAX_RESERVE_BPS || safetyShareBps_ > BPS || feeRecipient_ == address(0)) revert BadConfig();
        accrueAll();
        reserveBps = reserveBps_;
        safetyShareBps = safetyShareBps_;
        feeRecipient = feeRecipient_;
        emit ReserveSet(reserveBps_, safetyShareBps_, feeRecipient_);
    }

    /// @notice Smallest debt of a position, in units of the asset: 1 to 1,000 whole tokens (ZC-M-28: a value in the
    ///         wrong unit would stop every borrow, or switch the floor off).
    function setMinDebt(uint256 minDebt_) external onlyOwner {
        uint256 one = 10 ** _assetDecimals;
        if (minDebt_ < one || minDebt_ > 1_000 * one) revert BadConfig();
        minDebt = minDebt_;
        emit MinDebtSet(minDebt_);
    }

    function setKeeper(address keeper_, address backstopReceiver_) external onlyOwner {
        if (backstopReceiver_ == address(0)) revert BadConfig();
        keeper = keeper_;
        backstopReceiver = backstopReceiver_;
        emit KeeperSet(keeper_, backstopReceiver_);
    }

    /// @notice Anyone can top up the safety fund.
    function fundSafety(uint256 amount) external nonReentrant {
        accrueAll();
        _pullExact(asset(), msg.sender, amount);
        safetyFund += amount;
        emit SafetyFunded(msg.sender, amount);
    }

    function claimFees() external nonReentrant {
        accrueAll();
        uint256 bal = _bal(asset());
        uint256 avail = bal > safetyFund ? bal - safetyFund : 0;
        uint256 amt = protocolFees < avail ? protocolFees : avail;
        protocolFees -= amt;
        IERC20(asset()).safeTransfer(feeRecipient, amt);
        emit FeesClaimed(amt);
    }

    /// @notice Withdraw seized collateral that could not be sent to you in a liquidation.
    function withdrawClaimable(address coll, address to, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        claimable[msg.sender][coll] -= amount; // reverts on underflow
        parked[coll] -= amount;
        _send(coll, to, amount);
    }

    /// @notice Book the loss of a market whose collateral the Pool can no longer deliver: no liquidator pays for
    ///         collateral that can't move or is not there, so no liquidation would ever book it (ZC-M-10, M-32).
    ///         Only while a send of one unit from the Pool to itself fails (frozen by its issuer), or while the
    ///         Pool holds less of the token than its positions and parked claims add up to. The market's whole
    ///         debt is written off like bad debt (safety fund first, then the market's allocation, then the
    ///         vault), the market stops accruing and takes no new collateral or borrows, for good. Nothing is
    ///         taken from anyone: positions keep their collateral and their debt. What they repay later, or a
    ///         liquidation pays, goes to the safety fund and not into the share price: a deposit placed after the
    ///         write-off can't take a recovery from the LPs who carried it (ZC-M-33).
    function impairMarket(address coll) external onlyOwner nonReentrant {
        Market storage m = markets[coll];
        if (m.debtScaled == 0) revert BadConfig();
        // the send is tried first: a token whose balance can't be read any more fails it, and its market can still
        // be booked (pre-audit M-U)
        if (IERC20(coll).trySafeTransfer(address(this), 1) && _bal(coll) >= m.collateral + parked[coll]) revert BadConfig();
        accrueAll();
        uint256 debt = m.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil);
        m.enabled = false;
        m.debtScaled = 0;
        impaired[coll] = true;
        emit Impaired(coll, debt);
        _writeOff(coll, address(0), m, debt);
    }

    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Ownership can't be given up: a pool with no owner could never rotate its keeper, change its
    ///         receivers or be unpaused again (audit N-04).
    function renounceOwnership() public pure override {
        revert NoRenounce();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ================================================================ internal

    /// @dev An enabled market whose Pool balance still covers all its positions' collateral: while it does not (a
    ///      token that shrank, was clawed back or charged a fee), no new collateral or borrow, so new deposits never
    ///      pay for the shortfall (ZC-M-05). Withdrawals and liquidations do not pass here.
    function _market(address coll) internal view returns (Market storage m) {
        m = markets[coll];
        if (!m.enabled) revert MarketOff();
        if (_bal(coll) < m.collateral + parked[coll]) revert Short();
    }

    /// @dev Bad debt: the safety fund first, then a loss to this market's allocation, and past that to the rest of
    ///      the vault (shared by LPs through the share price).
    function _writeOff(address coll, address borrower, Market storage m, uint256 left) internal {
        uint256 covered = left > safetyFund ? safetyFund : left;
        safetyFund -= covered;
        uint256 loss = left - covered;
        m.allocated = m.allocated > loss ? m.allocated - loss : 0;
        _absorbDeficit();
        emit BadDebt(coll, borrower, covered, loss);
    }

    /// @dev USDC paid into a market whose debt was written off: to the safety fund (ZC-M-33).
    function _recovered(address coll, uint256 amount) internal {
        if (impaired[coll]) safetyFund += amount;
    }

    function _reduceDebt(Market storage m, Position storage p, uint256 scaled) internal {
        p.debtScaled -= scaled;
        m.debtScaled = m.debtScaled > scaled ? m.debtScaled - scaled : 0;
    }

    /// @dev A write-off larger than the market's allocation spills into the rest of the vault: take what idle
    ///      USDC can't absorb from the other markets, so totalAssets never counts USDC that is gone.
    function _absorbDeficit() internal {
        accrueAll();
        (uint256 have, uint256 out) = _books();
        if (have >= out) return;
        uint256 deficit = out - have;
        for (uint256 i; i < marketList.length && deficit != 0; ++i) {
            Market storage o = markets[marketList[i]];
            uint256 cut = Math.min(o.allocated, deficit);
            o.allocated -= cut;
            deficit -= cut;
        }
    }

    /// @dev A borrow or a collateral withdrawal may carry a keeper price signed up to this many seconds before the
    ///      newest one used for the token (PriceModule.OPEN_KEEPER_AGE, the oldest price it accepts for them).
    uint64 internal constant OPEN_LAG = 15;
    /// @dev A liquidation may carry a keeper price signed up to this many seconds before the newest one used for
    ///      the token (audit 3 L-02): with none, anyone relaying each new signature made queued liquidations revert.
    uint64 internal constant LIQ_LAG = 10;

    /// @dev Refuse a keeper signature older than the newest one already used for that token (CK10). A liquidation
    ///      (`liq`) gets LIQ_LAG of room (audit 3 L-02). A borrow or a withdrawal gets OPEN_LAG: with none, anybody who
    ///      relayed each new signature the moment it was signed made everybody else's transaction, signed a second
    ///      earlier, revert. The price is still checked in full by PriceModule, age included, and PriceModule never
    ///      values it above a newer keeper price that is already on chain (its last heartbeat). A pegged
    ///      token's keeper price is never read, so it is never recorded either (audit C-02: an unchecked far-future
    ///      timestamp pinned the record for good). Any other timestamp recorded here has been checked by
    ///      PriceModule (signature, age, at most MAX_KEEPER_AHEAD ahead) in the same call, or the call reverts.
    function _fresh(address token, SignedPrice calldata k, bool liq) internal {
        if (k.timestamp == 0 || prices.pegged(token)) return;
        uint64 last = lastKeeperTs[token];
        unchecked {
            // a timestamp near the top of uint64 wraps and is refused here; PriceModule refuses it anyway
            if (k.timestamp + (liq ? LIQ_LAG : OPEN_LAG) < last) revert OldKeeperPrice();
        }
        if (k.timestamp > last) lastKeeperTs[token] = k.timestamp;
        // every keeper price used here is also a heartbeat: route B stays closed while the keeper
        // signs, whoever relays the signature (ZC-H-02)
        prices.heartbeat(token, k);
    }

    function _values(
        address coll,
        Market storage m,
        Position storage p,
        SignedPrice calldata kc,
        SignedPrice calldata kl,
        bool liq
    ) internal returns (uint256 debtUsd, uint256 collUsd) {
        (uint256 pc, uint256 pl) = _prices(coll, kc, kl, liq);
        debtUsd = p.debtScaled.mulDiv(m.borrowIndex, RAY, Math.Rounding.Ceil).mulDiv(pl, 10 ** _assetDecimals, Math.Rounding.Ceil);
        collUsd = p.collateral.mulDiv(pc, 10 ** m.decimals);
    }

    /// @dev A position with debt after a borrow or a withdrawal: within maxLtv, and with enough collateral that it
    ///      can't turn into dust before it reaches liqLtv (audit C-11).
    function _checkOpen(address coll, Market storage m, Position storage p, SignedPrice calldata kc, SignedPrice calldata kl)
        internal
    {
        (uint256 debtUsd, uint256 collUsd) = _values(coll, m, p, kc, kl, false);
        if (debtUsd * BPS > uint256(m.maxLtvBps) * collUsd) revert TooRisky();
        if (collUsd * (BPS - m.maxLtvBps) < DUST_USD * BPS) revert TooRisky();
    }

    /// @dev PriceModule's risk prices of the collateral and the asset; `liq` is a liquidation. Records the keeper
    ///      timestamps so an older signature can't be used afterwards. Which sources price it, and whether a missing
    ///      keeper price is accepted (the keeper-free route), is PriceModule's decision alone.
    function _prices(address coll, SignedPrice calldata kc, SignedPrice calldata kl, bool liq)
        internal
        returns (uint256 pc, uint256 pl)
    {
        _fresh(coll, kc, liq);
        _fresh(asset(), kl, liq);
        return prices.getRiskPrices(coll, asset(), kc, kl, liq);
    }

    /// @dev Send collateral; reverts when more than `amount` left the Pool's balance.
    function _send(address token, address to, uint256 amount) internal {
        uint256 before = _bal(token);
        IERC20(token).safeTransfer(to, amount);
        if (before > _bal(token) + amount) revert BadToken();
    }

    /// @dev Send seized collateral; what the token refused to send is parked for `to`. Returns how much left the
    ///      Pool's balance. A token that reports a send as done is taken at its word, as safeTransfer would.
    function _sendOrPark(address token, address to, uint256 amount) internal returns (uint256 taken) {
        uint256 before = _bal(token);
        bool sent = IERC20(token).trySafeTransfer(to, amount);
        uint256 afterBal = _bal(token);
        taken = before > afterBal ? before - afterBal : 0;
        if (!sent && taken < amount) {
            claimable[to][token] += amount - taken;
            parked[token] += amount - taken;
            emit Parked(to, token, amount - taken);
        }
    }

    function _bal(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this));
    }

    /// @dev Pull exactly `amount`; rejects fee-on-transfer tokens.
    function _pullExact(address token, address from, uint256 amount) internal {
        uint256 before = _bal(token);
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (_bal(token) - before != amount) revert BadToken();
    }
}
