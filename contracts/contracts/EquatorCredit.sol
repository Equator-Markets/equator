// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PriceModule, SignedPrice} from "./PriceModule.sol";

/// @title Equator Credit
/// @notice Peer-to-peer loans on Elysium. One lender, one borrower, terms both agreed to.
///         - Lend offers escrow principal; borrow offers escrow collateral.
///         - Offers are taken directly, matched against each other (preset rounds), or countered.
///         - Standard loans (threshold 0) never read a price: repay by the due date or the lender
///           claims the collateral.
///         - Loans with a liquidation threshold can be closed once debt / collateral value reaches the
///           threshold, also after the due date until the lender claims the default. The lender is paid in
///           collateral (debt + full-term interest + agreed bonus, or all of it) and the rest goes back to the
///           borrower; nothing is sold. Prices come from PriceModule; sources that disagree mean no action.
///           The loan token of such a loan must be pegged in PriceModule (a USD stablecoin): the debt is then
///           $1 a unit and only the collateral is priced (ZC-H-05, M-12, M-13, M-16, M-23).
///         - A loan past its due date and grace period goes to the lender in two steps: a notice, then the claim
///           DEFAULT_NOTICE later. Until then it can still be repaid (ZC-M-03).
/// @dev    No upgradeability and no admin path to user funds. Pause blocks new loans and liquidations;
///         repay, default claims, cancels and withdrawals always work.
contract EquatorCredit is ReentrancyGuard, Ownable2Step, Pausable {
    using SafeERC20 for IERC20;

    uint16 public constant BPS = 10_000;
    uint16 public constant MAX_FEE_BPS = 100; // 1% hard cap on the origination fee
    uint16 public constant MAX_BONUS_BPS = 2_000; // 20% liquidation bonus cap
    uint16 public constant BONUS_ALL = type(uint16).max; // lender takes all collateral on a breach
    uint16 public constant MAX_THRESHOLD_BPS = 9_500;
    uint32 public constant MIN_DURATION = 1 days;
    uint32 public constant MAX_DURATION = 730 days;
    uint32 public constant MAX_APR_BPS = 1_000_000; // 10,000% APR, a sanity bound only
    uint32 public constant GRACE = 1 days;
    /// @notice Time between the notice of a default (the first claimDefault call after the grace period) and the
    ///         claim itself. The loan can be repaid until it has passed, so a chain stop over the end of the grace
    ///         period does not take the borrower's last chance to repay (ZC-M-03). The force-inclusion window
    ///         (about 19 hours on Elysium) does not bound this on its own: both calls can be forced in at their
    ///         enqueue times while nobody else can act (audit 3 M-03). 72 hours means that attack needs a sequencer
    ///         outage lasting 72 hours past the grace end; a borrower can force repay() in through the delayed
    ///         inbox meanwhile (with an approve first when no allowance is set: contracts/README.md).
    uint32 public constant DEFAULT_NOTICE = 72 hours;
    uint256 public constant YEAR = 365 days;
    /// @notice A loan with a liquidation level must open at least this far below it (audit N-01: with no margin, a
    ///         taker could open on an older keeper price and liquidate at once on the newest).
    uint16 public constant OPEN_MARGIN_BPS = 500;
    /// @dev A loan open may carry a keeper price signed up to this many seconds before the newest one used for
    ///         the token (PriceModule.OPEN_KEEPER_AGE, the oldest price it accepts for an open). See _fresh.
    uint64 internal constant OPEN_LAG = 15;
    /// @dev A liquidation may carry a keeper price signed up to this many seconds before the newest one used for
    ///      the token (audit 3 L-02).
    uint64 internal constant LIQ_LAG = 10;
    /// @dev Highest minimum principal the owner can set, in whole loan tokens: a value entered with the wrong
    ///         number of decimals would otherwise stop every new offer in that token.
    uint256 internal constant MAX_MIN_PRINCIPAL = 10_000_000;
    /// @notice Gas a payout (`_push`) gives the token's transfer. A token that burns more just fails and the
    ///         amount is parked, so it can't make repay() or liquidate() run out of gas (audit ZC-M-07). Enough
    ///         for a proxied token such as USDC.
    uint256 public constant PUSH_GAS = 150_000;
    /// @notice Gas a payout gives each balanceOf read of the token.
    uint256 public constant BALANCE_GAS = 50_000;

    /// @dev For a lend offer `principal`/`collateral` are the totals defining the required ratio.
    ///      For a borrow offer they are the amount asked and the collateral posted.
    struct Terms {
        address loanToken;
        address collToken;
        uint256 principal;
        uint256 collateral;
        uint32 aprBps;
        uint32 duration;
        uint16 thresholdBps; // 0 = standard loan
        uint16 bonusBps; // ignored when thresholdBps == 0; BONUS_ALL = all collateral
    }

    struct Offer {
        address maker;
        bool isLend;
        bool allowPartial; // lend offers only
        bool open;
        uint64 expiry;
        address taker; // zero = anyone
        uint256 remaining; // principal left (lend) or collateral escrowed (borrow)
        Terms t;
    }

    struct Counter {
        uint256 offerId;
        address proposer;
        uint64 expiry;
        bool open;
        Terms t;
    }

    enum Status {
        None,
        Active,
        Repaid,
        Defaulted,
        Liquidated
    }

    struct Loan {
        address borrower;
        address lender;
        uint64 start;
        Status status;
        Terms t;
    }

    PriceModule public immutable prices;

    uint256 public offerCount;
    uint256 public counterCount;
    uint256 public loanCount;
    mapping(uint256 => Offer) internal _offers;
    mapping(uint256 => Counter) internal _counters;
    mapping(uint256 => Loan) internal _loans;

    uint16 public feeBps; // origination fee, % of principal (0 by default)
    address public feeRecipient;
    /// @notice Equator's share of the interest paid on repayment (10% by default). The lender gets the rest.
    uint16 public interestFeeBps = 1_000;
    uint16 public constant MAX_INTEREST_FEE_BPS = 2_000;

    /// @notice Only allowlisted tokens can be lent or posted as collateral.
    mapping(address => bool) public allowedToken;

    /// @notice Highest liquidation threshold allowed per collateral token (0 = no threshold loans).
    mapping(address => uint16) public maxThresholdBps;
    /// @notice Caps on threshold loans, per loan token: per loan and outstanding total.
    mapping(address => uint256) public perLoanCap;
    mapping(address => uint256) public totalCap;
    mapping(address => uint256) public thresholdOutstanding;
    /// @notice Smallest principal per loan token for an offer, a counter or a partial take (0 = none).
    mapping(address => uint256) public minPrincipal;
    /// @notice Newest keeper signature timestamp used per token; older ones are refused (CK10).
    mapping(address => uint64) public lastKeeperTs;
    /// @notice What Credit owes per token: open offer and counter escrow, active loans' collateral and parked
    ///         payouts. While its balance of a token is below this, no new escrow in that token is taken, so new
    ///         deposits never pay for a shortfall (a token that shrank, was clawed back or charged a fee: ZC-M-03).
    mapping(address => uint256) public owed;

    /// @notice Funds that could not be pushed (e.g. a blocklisted receiver) wait here.
    mapping(address => mapping(address => uint256)) public claimable;
    /// @notice Part of the parked funds that cash is kept for, per token and per claimant: what a repayment
    ///         brought in, and what the balance covered of any other payout when it parked. Escrow exits and
    ///         other payouts leave at least this much of the token in Credit, so a claim that parks can't pay
    ///         for an earlier shortfall, and a later payout can't leave on its cash (ZC-M-05, M-37).
    mapping(address => uint256) public reserved;
    mapping(address => mapping(address => uint256)) public reservedOf;
    /// @notice When the default of a loan was announced (claimDefault); 0 = not yet.
    mapping(uint256 => uint64) public defaultNoticeAt;

    event OfferCreated(uint256 indexed id, address indexed maker, bool isLend, Terms t, address taker, uint64 expiry, bool allowPartial);
    event OfferCancelled(uint256 indexed id, uint256 refunded);
    event CounterProposed(uint256 indexed cid, uint256 indexed offerId, address indexed proposer, Terms t, uint64 expiry);
    event CounterWithdrawn(uint256 indexed cid);
    event LoanOpened(uint256 indexed loanId, address indexed borrower, address indexed lender, Terms t, uint256 fee, uint256 source);
    event LoanRepaid(uint256 indexed loanId, uint256 principal, uint256 interest);
    event LoanDefaulted(uint256 indexed loanId, uint256 collateral);
    event DefaultNotice(uint256 indexed loanId, uint64 claimableAt);
    event LoanLiquidated(uint256 indexed loanId, uint256 toLender, uint256 toBorrower, uint256 collPrice, uint256 loanPrice);
    event FeeUpdated(uint16 feeBps, address feeRecipient);
    event InterestFeeUpdated(uint16 interestFeeBps);
    event TokenAllowed(address indexed token, bool allowed);
    event InterestFeePaid(uint256 indexed loanId, uint256 fee);
    event ThresholdTokenSet(address indexed collToken, uint16 maxThresholdBps);
    event CapsSet(address indexed loanToken, uint256 perLoan, uint256 total);
    event Parked(address indexed to, address indexed token, uint256 amount);
    /// @notice A payout of `amount` took `taken` from Credit's balance (a send tax on top): the token is no longer
    ///         allowed, so no new escrow can come in and pay for it (audit ZC-M-03).
    event SendOverdrawn(address indexed token, uint256 amount, uint256 taken);
    event MinPrincipalSet(address indexed loanToken, uint256 minPrincipal);

    error ZeroAmount();
    error ZeroAddress();
    error TokenNotAllowed(address token);
    error SameToken();
    error BadExpiry();
    error BadTerms();
    error NotOpen();
    error Expired();
    error NotMaker();
    error NotProposer();
    error NotAllowedTaker();
    error PartialNotAllowed();
    error TooMuch();
    error TermsMismatch();
    error NotActive();
    error PastDue();
    error NotDue();
    error NoThreshold();
    error ThresholdNotAllowed();
    error CapExceeded();
    error Healthy();
    error NotLender();
    error FeeTooHigh();
    error UnsupportedToken();
    error SelfLoan();
    error BelowMinimum();
    error OpensLiquidatable();
    error OldKeeperPrice();
    error NoRenounce();
    error LowGas();
    error Short(address token);

    constructor(address owner_, PriceModule prices_) Ownable(owner_) {
        if (address(prices_) == address(0)) revert ZeroAddress();
        prices = prices_;
        feeRecipient = owner_;
    }

    // ================================================================ offers

    /// @notice Post a lend offer (escrows `t.principal`) or a borrow offer (escrows `t.collateral`).
    function createOffer(bool isLend, Terms calldata t, address taker, uint64 expiry, bool allowPartial)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 id)
    {
        _checkTerms(t);
        if (expiry <= block.timestamp) revert BadExpiry();
        if (!isLend && allowPartial) revert PartialNotAllowed();

        uint256 escrow = isLend ? t.principal : t.collateral;
        _pullExact(isLend ? t.loanToken : t.collToken, msg.sender, escrow, true);

        id = ++offerCount;
        _offers[id] = Offer({
            maker: msg.sender,
            isLend: isLend,
            allowPartial: allowPartial,
            open: true,
            expiry: expiry,
            taker: taker,
            remaining: escrow,
            t: t
        });
        emit OfferCreated(id, msg.sender, isLend, t, taker, expiry, allowPartial);
    }

    /// @notice Take an offer as written. On a lend offer, borrow `principal` and post the pro-rata collateral;
    ///         on a partial offer, a `principal` above what is left takes what is left. On a borrow offer, fund
    ///         it in full (`principal` must equal the ask).
    ///         A loan with a liquidation level is priced when it opens (pass keeper prices, and the RedStone
    ///         payload when needed); it is refused if it would already be at its level, full interest counted.
    function take(uint256 id, uint256 principal, SignedPrice calldata kColl, SignedPrice calldata kLoan)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 loanId)
    {
        Offer storage o = _live(id);
        if (o.taker != address(0) && o.taker != msg.sender) revert NotAllowedTaker();
        if (o.maker == msg.sender) revert SelfLoan();
        if (principal == 0) revert ZeroAmount();
        Terms memory lt = o.t;

        if (o.isLend) {
            if (principal > o.remaining) {
                // a partial offer was taken from since the taker looked: take what is left (ZC-M-02)
                if (!o.allowPartial) revert TooMuch();
                principal = o.remaining;
            }
            if (!o.allowPartial && principal != o.remaining) revert PartialNotAllowed();
            if (principal != o.remaining) {
                // a partial take is at least the minimum and leaves at least the minimum: no dust remainder that
                // stands in the way of whoever wants the rest (ZC-M-02)
                uint256 min = minPrincipal[lt.loanToken];
                if (principal < min || o.remaining - principal < min) revert BelowMinimum();
            }
            uint256 coll = Math.mulDiv(principal, o.t.collateral, o.t.principal, Math.Rounding.Ceil);
            o.remaining -= principal;
            if (o.remaining == 0) o.open = false;
            _pullExact(lt.collToken, msg.sender, coll, true);
            lt.principal = principal;
            lt.collateral = coll;
            loanId = _openLoan(msg.sender, o.maker, lt, id, kColl, kLoan);
        } else {
            if (principal != o.t.principal) revert PartialNotAllowed();
            o.open = false;
            o.remaining = 0;
            _pullExact(lt.loanToken, msg.sender, principal, true);
            loanId = _openLoan(o.maker, msg.sender, lt, id, kColl, kLoan);
        }
    }

    /// @notice Pair a lend offer with a borrow offer on identical preset terms. Anyone may call (the
    ///         round keeper does at the end of each round). The borrow offer must post at least the lend
    ///         offer's collateral ratio. A borrow offer is matched in full or not at all: anyone may call this,
    ///         so a match must not be able to shrink somebody's loan. A take from the lend offer that leaves less
    ///         than the borrow offer asks for therefore makes the match revert (TooMuch); that take is a real loan
    ///         of at least the minimum, and the borrower can take the lend offer, which settles on what is left
    ///         (accepted, what is left of ZC-M-02).
    function matchOffers(uint256 lendId, uint256 borrowId, SignedPrice calldata kColl, SignedPrice calldata kLoan)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 loanId)
    {
        Offer storage l = _live(lendId);
        Offer storage b = _live(borrowId);
        if (!l.isLend || b.isLend) revert TermsMismatch();
        if (l.maker == b.maker) revert SelfLoan();
        if (l.taker != address(0) && l.taker != b.maker) revert NotAllowedTaker();
        if (b.taker != address(0) && b.taker != l.maker) revert NotAllowedTaker();
        Terms memory lt = l.t;
        Terms memory bt = b.t;
        if (
            lt.loanToken != bt.loanToken || lt.collToken != bt.collToken || lt.aprBps != bt.aprBps
                || lt.duration != bt.duration || lt.thresholdBps != bt.thresholdBps || lt.bonusBps != bt.bonusBps
        ) revert TermsMismatch();
        if (bt.principal > l.remaining) revert TooMuch();
        if (!l.allowPartial && bt.principal != l.remaining) revert PartialNotAllowed();
        // as a partial take: what a match leaves in the lend offer is nothing, or at least the minimum (ZC-M-02)
        if (bt.principal != l.remaining && l.remaining - bt.principal < minPrincipal[lt.loanToken]) revert BelowMinimum();
        // borrow collateral / principal >= lend collateral / principal
        if (bt.collateral * lt.principal < lt.collateral * bt.principal) revert TermsMismatch();

        l.remaining -= bt.principal;
        if (l.remaining == 0) l.open = false;
        b.open = false;
        b.remaining = 0;
        loanId = _openLoan(b.maker, l.maker, bt, lendId, kColl, kLoan);
    }

    /// @notice Maker closes an offer and takes back the unused escrow. Works when paused and after expiry.
    function cancelOffer(uint256 id) external nonReentrant {
        Offer storage o = _offers[id];
        if (o.maker != msg.sender) revert NotMaker();
        if (!o.open) revert NotOpen();
        uint256 refund = o.remaining;
        o.remaining = 0;
        o.open = false;
        _sendExact(o.isLend ? o.t.loanToken : o.t.collToken, o.maker, refund);
        emit OfferCancelled(id, refund);
    }

    // ================================================================ counter-offers

    /// @notice Counter an offer with different terms (same tokens). The proposer escrows their side:
    ///         collateral when countering a lend offer, principal when countering a borrow offer.
    function proposeCounter(uint256 offerId, Terms calldata t, uint64 expiry)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 cid)
    {
        Offer storage o = _live(offerId);
        if (o.taker != address(0) && o.taker != msg.sender) revert NotAllowedTaker();
        if (o.maker == msg.sender) revert SelfLoan();
        if (t.loanToken != o.t.loanToken || t.collToken != o.t.collToken) revert TermsMismatch();
        _checkTerms(t);
        if (expiry <= block.timestamp) revert BadExpiry();

        if (o.isLend) {
            if (t.principal > o.remaining) revert TooMuch();
            if (!o.allowPartial && t.principal != o.remaining) revert PartialNotAllowed();
            // as a partial take: a counter for part of the offer leaves at least the minimum (ZC-M-02)
            if (t.principal != o.remaining && o.remaining - t.principal < minPrincipal[t.loanToken]) revert BelowMinimum();
            _pullExact(t.collToken, msg.sender, t.collateral, true);
        } else {
            if (t.collateral > o.remaining) revert TooMuch();
            _pullExact(t.loanToken, msg.sender, t.principal, true);
        }

        cid = ++counterCount;
        _counters[cid] = Counter({offerId: offerId, proposer: msg.sender, expiry: expiry, open: true, t: t});
        emit CounterProposed(cid, offerId, msg.sender, t, expiry);
    }

    /// @notice Offer maker accepts a counter; the loan opens on the counter's terms. A counter for more than a
    ///         partial lend offer has left settles on what is left, with the collateral in proportion.
    function acceptCounter(uint256 cid, SignedPrice calldata kColl, SignedPrice calldata kLoan)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 loanId)
    {
        Counter storage c = _counters[cid];
        if (!c.open) revert NotOpen();
        if (block.timestamp >= c.expiry) revert Expired();
        Offer storage o = _live(c.offerId);
        if (o.maker != msg.sender) revert NotMaker();
        Terms memory t = c.t;
        c.open = false;

        if (o.isLend) {
            if (t.principal > o.remaining) {
                // the offer was taken from since the counter was made: settle on what is left at the counter's own
                // ratio and hand the unused collateral back, so a small take can't void the counter (ZC-M-02)
                uint256 left = o.remaining;
                if (left < minPrincipal[t.loanToken]) revert BelowMinimum();
                uint256 coll = Math.mulDiv(t.collateral, left, t.principal, Math.Rounding.Ceil);
                uint256 back = t.collateral - coll;
                t.principal = left;
                t.collateral = coll;
                if (back > 0) _push(t.collToken, c.proposer, back, false);
            }
            uint256 rest = o.remaining - t.principal;
            o.remaining = rest;
            if (rest == 0) {
                o.open = false;
            } else if (rest < minPrincipal[t.loanToken]) {
                // the offer was taken from since the counter was made, and what this loan leaves is under the
                // minimum: it goes back to the maker with the offer closed, not left behind as dust (ZC-M-02)
                o.remaining = 0;
                o.open = false;
                _push(t.loanToken, o.maker, rest, false);
                emit OfferCancelled(c.offerId, rest);
            }
            loanId = _openLoan(c.proposer, o.maker, t, c.offerId, kColl, kLoan);
        } else {
            if (t.collateral > o.remaining) revert TooMuch();
            uint256 refund = o.remaining - t.collateral;
            o.remaining = 0;
            o.open = false;
            if (refund > 0) _push(t.collToken, o.maker, refund, false);
            loanId = _openLoan(o.maker, c.proposer, t, c.offerId, kColl, kLoan);
        }
    }

    /// @notice Proposer takes their escrow back. Works any time before acceptance, including when paused.
    function withdrawCounter(uint256 cid) external nonReentrant {
        Counter storage c = _counters[cid];
        if (c.proposer != msg.sender) revert NotProposer();
        if (!c.open) revert NotOpen();
        c.open = false;
        bool lend = _offers[c.offerId].isLend;
        _sendExact(lend ? c.t.collToken : c.t.loanToken, c.proposer, lend ? c.t.collateral : c.t.principal);
        emit CounterWithdrawn(cid);
    }

    // ================================================================ loans

    /// @notice Repay principal + the full agreed interest (see interestDue). Anyone may pay; collateral always
    ///         returns to the borrower. Open until the due date plus the grace period, and after that until the
    ///         notice of a default has run out (claimDefault).
    function repay(uint256 loanId) external nonReentrant {
        Loan storage L = _loans[loanId];
        if (L.status != Status.Active) revert NotActive();
        if (block.timestamp > uint256(L.start) + L.t.duration + GRACE) {
            uint64 n = defaultNoticeAt[loanId];
            if (n != 0 && block.timestamp >= uint256(n) + DEFAULT_NOTICE) revert PastDue();
        }
        uint256 interest = interestDue(loanId);
        uint256 due = L.t.principal + interest;
        L.status = Status.Repaid;
        if (L.t.thresholdBps != 0) thresholdOutstanding[L.t.loanToken] -= L.t.principal;

        uint256 fee = (interest * interestFeeBps) / BPS;
        // a repayment is never refused for a shortfall: that would force a default
        _pullExact(L.t.loanToken, msg.sender, due, false);
        // what the payer just brought in is kept for the lender and the fee if it has to park (ZC-M-05)
        if (fee > 0) {
            _push(L.t.loanToken, feeRecipient, fee, true);
            emit InterestFeePaid(loanId, fee);
        }
        _push(L.t.loanToken, L.lender, due - fee, true);
        _push(L.t.collToken, L.borrower, L.t.collateral, false);
        emit LoanRepaid(loanId, L.t.principal, interest);
    }

    /// @notice After the due date plus the grace period, the collateral goes to the lender, in two calls. Anyone
    ///         may make them. The first records the notice of default; the second, DEFAULT_NOTICE or more later,
    ///         sends the collateral. In between the loan can still be repaid: if the chain makes no block over the
    ///         end of the grace period, the borrower still has that time on the restarted chain (ZC-M-03).
    ///         Until the claim, a threshold loan that reaches its threshold can still be liquidated, and the
    ///         borrower then gets back what is left after debt + interest + bonus (Zero Cool L-07: kept as is).
    function claimDefault(uint256 loanId) external nonReentrant {
        Loan storage L = _loans[loanId];
        if (L.status != Status.Active) revert NotActive();
        if (block.timestamp <= uint256(L.start) + L.t.duration + GRACE) revert NotDue();
        uint64 n = defaultNoticeAt[loanId];
        if (n == 0) {
            defaultNoticeAt[loanId] = uint64(block.timestamp);
            emit DefaultNotice(loanId, uint64(block.timestamp) + DEFAULT_NOTICE);
            return;
        }
        if (block.timestamp < uint256(n) + DEFAULT_NOTICE) revert NotDue();
        L.status = Status.Defaulted;
        if (L.t.thresholdBps != 0) thresholdOutstanding[L.t.loanToken] -= L.t.principal;
        _push(L.t.collToken, L.lender, L.t.collateral, false);
        emit LoanDefaulted(loanId, L.t.collateral);
    }

    /// @notice Close a threshold loan whose LTV has reached its threshold. With a keeper price anyone may call;
    ///         without one (route B), only the lender (audit 3 M-19). The threshold is tested at the higher of K
    ///         and F. What the lender is owed (debt + bonus) is counted at the lower of them, but at no less than
    ///         95% of the higher one (PriceModule.getLiquidationPrices, audit 3 M-10).
    /// @param kColl keeper-signed price of the collateral. Empty (timestamp 0) only on route B, see
    ///        PriceModule.fallbackAllowed
    /// @param kLoan empty (timestamp 0): the loan token of a threshold loan is pegged
    function liquidate(uint256 loanId, SignedPrice calldata kColl, SignedPrice calldata kLoan)
        external
        nonReentrant
        whenNotPaused
    {
        Loan storage L = _loans[loanId];
        if (L.status != Status.Active) revert NotActive();
        if (L.t.thresholdBps == 0) revert NoThreshold();
        Terms memory t = L.t;
        if (kColl.timestamp == 0 && msg.sender != L.lender) revert NotLender();

        _fresh(t.collToken, kColl, true);
        _fresh(t.loanToken, kLoan, true);
        (uint256 pColl, uint256 pLoan, uint256 pPay) = _prices(t.collToken, t.loanToken, kColl, kLoan, true);
        uint256 debt = t.principal + interestDue(loanId);
        uint256 debtUsd = Math.mulDiv(debt, pLoan, 10 ** prices.decimalsOf(t.loanToken));
        uint8 cd = prices.decimalsOf(t.collToken);
        uint256 collUsd = Math.mulDiv(t.collateral, pColl, 10 ** cd);
        if (debtUsd * BPS < collUsd * t.thresholdBps) revert Healthy();

        uint256 toLender = t.collateral;
        if (t.bonusBps != BONUS_ALL) {
            uint256 owedUsd = Math.mulDiv(debtUsd, BPS + t.bonusBps, BPS);
            uint256 owedColl = Math.mulDiv(owedUsd, 10 ** cd, pPay, Math.Rounding.Ceil);
            if (owedColl < toLender) toLender = owedColl;
        }
        uint256 toBorrower = t.collateral - toLender;

        L.status = Status.Liquidated;
        thresholdOutstanding[t.loanToken] -= t.principal;
        _push(t.collToken, L.lender, toLender, false);
        if (toBorrower > 0) _push(t.collToken, L.borrower, toBorrower, false);
        emit LoanLiquidated(loanId, toLender, toBorrower, pColl, pLoan);
    }

    /// @notice Withdraw funds that could not be pushed to you.
    function withdrawClaimable(address token) external nonReentrant {
        _withdrawClaimable(token, msg.sender, claimable[msg.sender][token]);
    }

    /// @notice Withdraw `amount` of the funds that could not be pushed to you, to `to`: a part at a time for a
    ///         token that caps a transfer, or to another address when yours can't receive it (ZC-M-15).
    function withdrawClaimableTo(address token, address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        _withdrawClaimable(token, to, amount);
    }

    // ================================================================ views

    /// @notice Interest owed on a loan: always the full agreed amount (principal x APR x duration), whether the
    ///         loan is repaid early, liquidated or defaults. Fixed-term loans are a fixed deal. Rounded up for the lender.
    function interestDue(uint256 loanId) public view returns (uint256) {
        Loan storage L = _loans[loanId];
        return Math.mulDiv(L.t.principal, uint256(L.t.aprBps) * L.t.duration, YEAR * BPS, Math.Rounding.Ceil);
    }

    /// @notice Current debt / collateral value in bps at the liquidation prices, for UIs and the keeper.
    function ltvBps(uint256 loanId, SignedPrice calldata kColl, SignedPrice calldata kLoan)
        external
        view
        returns (uint256)
    {
        Loan storage L = _loans[loanId];
        Terms memory t = L.t;
        (uint256 pColl, uint256 pLoan,) = _prices(t.collToken, t.loanToken, kColl, kLoan, true);
        uint256 debtUsd = Math.mulDiv(t.principal + interestDue(loanId), pLoan, 10 ** prices.decimalsOf(t.loanToken));
        uint256 collUsd = Math.mulDiv(t.collateral, pColl, 10 ** prices.decimalsOf(t.collToken));
        if (collUsd == 0) return type(uint256).max; // dust collateral: no division by zero
        return Math.mulDiv(debtUsd, BPS, collUsd);
    }

    function getOffer(uint256 id) external view returns (Offer memory) {
        return _offers[id];
    }

    function getCounter(uint256 cid) external view returns (Counter memory) {
        return _counters[cid];
    }

    function getLoan(uint256 loanId) external view returns (Loan memory) {
        return _loans[loanId];
    }

    function dueAt(uint256 loanId) external view returns (uint256) {
        Loan storage L = _loans[loanId];
        return uint256(L.start) + L.t.duration;
    }

    // ================================================================ admin

    function setFee(uint16 feeBps_, address feeRecipient_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        // Credit itself can't hold fees: a fee sent to it would have no owner (ZC-L-02)
        if (feeRecipient_ == address(0) || feeRecipient_ == address(this)) revert ZeroAddress();
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
        emit FeeUpdated(feeBps_, feeRecipient_);
    }

    /// @notice Share of the interest that goes to the fee recipient, at most MAX_INTEREST_FEE_BPS. It is read when
    ///         a loan is repaid, so a change applies to loans that are already open (pre-audit N-10).
    function setInterestFee(uint16 bps) external onlyOwner {
        if (bps > MAX_INTEREST_FEE_BPS) revert FeeTooHigh();
        interestFeeBps = bps;
        emit InterestFeeUpdated(bps);
    }

    /// @notice Add or remove tokens from the allowlist. Removing one blocks new offers and counters only;
    ///         open loans, repayment, claims and cancels are unaffected. A token that is lent also needs a
    ///         smallest loan size (setMinPrincipal, 0 until set): without one a take of a single unit is accepted
    ///         and can leave a lend offer short of a waiting match (ZC-M-02, pre-audit N-06). The deployment sets
    ///         one for every loan token.
    function setAllowedTokens(address[] calldata tokens, bool allowed) external onlyOwner {
        for (uint256 i; i < tokens.length; ++i) {
            allowedToken[tokens[i]] = allowed;
            emit TokenAllowed(tokens[i], allowed);
        }
    }

    /// @notice Allow threshold loans against `collToken` up to `maxBps` (0 disables new ones).
    function setThresholdToken(address collToken, uint16 maxBps) external onlyOwner {
        if (maxBps > MAX_THRESHOLD_BPS) revert BadTerms();
        if (maxBps != 0 && (!prices.isEnabled(collToken) || prices.pegged(collToken))) revert ThresholdNotAllowed();
        maxThresholdBps[collToken] = maxBps;
        emit ThresholdTokenSet(collToken, maxBps);
    }

    function setMinPrincipal(address loanToken, uint256 amount) external onlyOwner {
        if (amount > MAX_MIN_PRINCIPAL * 10 ** IERC20Metadata(loanToken).decimals()) revert BadTerms();
        minPrincipal[loanToken] = amount;
        emit MinPrincipalSet(loanToken, amount);
    }

    /// @notice Caps on threshold loans in `loanToken`. Only a token that PriceModule prices as pegged can have
    ///         them: threshold loans are lent in a USD stablecoin (see _checkThresholdTokens). The total counts
    ///         every open threshold loan, whoever its parties are: one party with two addresses can fill it with
    ///         its own money and keep others out until the owner raises it (accepted, pre-audit N-09).
    function setCaps(address loanToken, uint256 perLoan, uint256 total) external onlyOwner {
        if ((perLoan != 0 || total != 0) && !prices.pegged(loanToken)) revert ThresholdNotAllowed();
        perLoanCap[loanToken] = perLoan;
        totalCap[loanToken] = total;
        emit CapsSet(loanToken, perLoan, total);
    }

    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Ownership can't be given up: a contract with no owner could never be unpaused again (audit N-04).
    function renounceOwnership() public pure override {
        revert NoRenounce();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ================================================================ internal

    function _live(uint256 id) internal view returns (Offer storage o) {
        o = _offers[id];
        if (!o.open) revert NotOpen();
        if (block.timestamp >= o.expiry) revert Expired();
    }

    function _checkTerms(Terms calldata t) internal view {
        if (t.principal == 0 || t.collateral == 0) revert ZeroAmount();
        if (t.principal < minPrincipal[t.loanToken]) revert BelowMinimum();
        if (t.loanToken == address(0) || t.collToken == address(0)) revert ZeroAddress();
        if (t.loanToken == t.collToken) revert SameToken();
        if (!allowedToken[t.loanToken]) revert TokenNotAllowed(t.loanToken);
        if (!allowedToken[t.collToken]) revert TokenNotAllowed(t.collToken);
        if (t.duration < MIN_DURATION || t.duration > MAX_DURATION) revert BadTerms();
        if (t.aprBps > MAX_APR_BPS) revert BadTerms();
        if (t.thresholdBps == 0) {
            if (t.bonusBps != 0) revert BadTerms();
        } else {
            _checkThresholdTokens(t);
            if (t.bonusBps != BONUS_ALL && t.bonusBps > MAX_BONUS_BPS) revert BadTerms();
        }
    }

    function _checkThresholdTokens(Terms memory t) internal view {
        uint16 maxT = maxThresholdBps[t.collToken];
        // a level at or under OPEN_MARGIN_BPS could never open (N-01)
        if (maxT == 0 || t.thresholdBps > maxT || t.thresholdBps <= OPEN_MARGIN_BPS) revert ThresholdNotAllowed();
        // The loan token must be pegged: the debt is then $1 a unit and only the collateral is priced. A loan
        // token with a moving price would need two keeper prices from the same moment, a keeper-free price of its
        // own and sources as fast as the collateral's (ZC-H-05, M-12, M-13, M-16, M-23).
        if (!prices.pegged(t.loanToken) || !prices.isEnabled(t.collToken)) revert ThresholdNotAllowed();
    }

    function _openLoan(
        address borrower,
        address lender,
        Terms memory t,
        uint256 source,
        SignedPrice calldata kColl,
        SignedPrice calldata kLoan
    ) internal returns (uint256 id) {
        // the allowlist may have tightened since the offer was posted
        if (!allowedToken[t.loanToken]) revert TokenNotAllowed(t.loanToken);
        if (!allowedToken[t.collToken]) revert TokenNotAllowed(t.collToken);
        // No loan opens on collateral Credit does not fully hold: the lender's principal would leave against a
        // claim the balance can't pay (ZC-M-06). The escrow pulled for this loan is counted already.
        if (IERC20(t.collToken).balanceOf(address(this)) < owed[t.collToken]) revert Short(t.collToken);
        if (t.thresholdBps != 0) {
            _checkThresholdTokens(t);
            // C1: a loan must not open at its level (OPEN_MARGIN_BPS below it). Same rule as Morpho (healthy when opened), with the full
            // agreed interest counted because that is what liquidation counts. As for a Pool borrow, the
            // collateral is valued at min(K, F) and nothing opens while F is invalid.
            _fresh(t.collToken, kColl, false);
            _fresh(t.loanToken, kLoan, false);
            (uint256 pColl, uint256 pLoan,) = _prices(t.collToken, t.loanToken, kColl, kLoan, false);
            uint256 interest = Math.mulDiv(t.principal, uint256(t.aprBps) * t.duration, YEAR * BPS, Math.Rounding.Ceil);
            uint256 debtUsd = Math.mulDiv(t.principal + interest, pLoan, 10 ** prices.decimalsOf(t.loanToken));
            uint256 collUsd = Math.mulDiv(t.collateral, pColl, 10 ** prices.decimalsOf(t.collToken));
            // N-01: and with a margin, for rounding and for the drift between the price of an open and the price of
            // a liquidation. It does not bound how far a price can be behind the market: PriceModule does, with a
            // keeper price at most OPEN_KEEPER_AGE old and F (ZC-H-04, M-19, audit 3 H-01)
            uint256 openMax = t.thresholdBps > OPEN_MARGIN_BPS ? t.thresholdBps - OPEN_MARGIN_BPS : 0;
            if (debtUsd * BPS >= collUsd * openMax) revert OpensLiquidatable();
            if (t.principal > perLoanCap[t.loanToken]) revert CapExceeded();
            uint256 out = thresholdOutstanding[t.loanToken] + t.principal;
            if (out > totalCap[t.loanToken]) revert CapExceeded();
            thresholdOutstanding[t.loanToken] = out;
        }
        id = ++loanCount;
        _loans[id] = Loan({borrower: borrower, lender: lender, start: uint64(block.timestamp), status: Status.Active, t: t});

        uint256 fee = (t.principal * feeBps) / BPS;
        if (fee > 0) _sendExact(t.loanToken, feeRecipient, fee);
        _sendExact(t.loanToken, borrower, t.principal - fee);
        emit LoanOpened(id, borrower, lender, t, fee, source);
    }

    /// @dev PriceModule's risk prices of the collateral and the loan token; `liq` is a liquidation, and `pay` is
    ///      then the price the lender's share is counted at: the lower of K and F, at no less than 95% of the
    ///      higher one (getLiquidationPrices). Which sources price it, and whether a missing keeper price is
    ///      accepted (route B), is
    ///      PriceModule's decision alone: nothing here lets a caller pick.
    function _prices(address coll, address loan, SignedPrice calldata kc, SignedPrice calldata kl, bool liq)
        internal
        view
        returns (uint256 pc, uint256 pl, uint256 pay)
    {
        if (liq) return prices.getLiquidationPrices(coll, loan, kc, kl);
        (pc, pl) = prices.getRiskPrices(coll, loan, kc, kl, false);
        pay = pc;
    }

    /// @dev Refuse a keeper signature older than the newest one already used for that token (CK10). A liquidation
    ///      (`liq`) gets LIQ_LAG of room (audit 3 L-02). A loan open gets OPEN_LAG: with none, anybody who relayed each
    ///      new signature the moment it was signed made everybody else's open, signed a second earlier, revert.
    ///      The price is still checked in full by PriceModule, age included, and PriceModule never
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

    /// @dev Pull exactly `amount`; rejects fee-on-transfer and other tokens that deliver less. With `fresh` (new
    ///      escrow), refused while Credit holds less of the token than it owes (ZC-M-03).
    function _pullExact(address token, address from, uint256 amount, bool fresh) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        if (fresh && before < owed[token]) revert Short(token);
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert UnsupportedToken();
        owed[token] += amount;
    }

    /// @dev `amount` of `token` is no longer owed. Never reverts, so the count can't block an exit.
    function _paid(address token, uint256 amount) internal {
        uint256 o = owed[token];
        owed[token] = o > amount ? o - amount : 0;
    }

    /// @dev Send `amount` out of the shared balance, or revert when more than that left it: a send tax on top
    ///      would otherwise be paid from other users' escrow (audit ZC-M-03).
    function _sendExact(address token, address to, uint256 amount) internal {
        _sendOut(token, to, amount, true);
    }

    /// @dev _sendExact; `keep` false skips the test that the cash kept for parked claims stays: only for the
    ///      withdrawal of such a claim itself (ZC-L-27). A send that took more than `amount` is refused, and so is
    ///      one that moved nothing. One that took less (a token that pays its sender on a transfer) is let
    ///      through, as in the Pool (ZC-M-07): refusing it would lock escrow and claims for good (pre-audit M-M).
    function _sendOut(address token, address to, uint256 amount, bool keep) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransfer(to, amount);
        uint256 afterBal = IERC20(token).balanceOf(address(this));
        uint256 left = before > afterBal ? before - afterBal : 0;
        if (left > amount || (left == 0 && amount != 0)) revert UnsupportedToken();
        // cash kept for parked claims stays (ZC-M-05)
        if (keep && afterBal < reserved[token]) revert Short(token);
        _paid(token, amount);
    }

    function _withdrawClaimable(address token, address to, uint256 amount) internal {
        uint256 a = claimable[msg.sender][token];
        if (amount == 0) revert ZeroAmount();
        if (amount > a) revert TooMuch();
        claimable[msg.sender][token] = a - amount;
        // the reserved part of the claim goes first
        uint256 r = reservedOf[msg.sender][token];
        if (r > amount) r = amount;
        if (r != 0) {
            reservedOf[msg.sender][token] -= r;
            reserved[token] -= r;
        }
        // A claim that cash was kept for is paid from that cash, also while the balance is under the total kept
        // (a token that lost balance since): the claimants it was kept for are not locked out by the test that
        // protects them (ZC-L-27). Any part of the withdrawal that no cash was kept for leaves the rest in place.
        _sendOut(token, to, amount, r != amount);
    }

    /// @dev Push funds; whatever did not leave (blocklisted receiver, a token that fails) is parked for
    ///      `withdrawClaimable`, so the other side's action never gets stuck. What left is measured, never taken
    ///      from the token's answer: a token that moves the funds and then returns false is not paid twice
    ///      (ZC-M-06). When the balance can't be read before the send, nothing is sent and the amount is parked;
    ///      when it can't be read after it, the call reverts: either way no amount is both sent and parked
    ///      (ZC-M-09). The token gets PUSH_GAS only (ZC-M-07). A payout that took more than `amount` (a send tax
    ///      on top) can't be undone without blocking a repayment, so the token is disallowed instead (ZC-M-03).
    ///      `fresh` marks what a repayment just brought in: if it parks, that cash is reserved for the claim. Any
    ///      other payout leaves the reserved cash in place and parks instead (ZC-M-05), and what the balance
    ///      still covers of it is reserved too (ZC-M-37).
    function _push(address token, address to, uint256 amount, bool fresh) internal {
        if (amount == 0) return;
        // enough for the token's share and the rest of this payout, so a caller can't starve it to force a park
        if (gasleft() < PUSH_GAS + PUSH_GAS / 63 + 2 * BALANCE_GAS + 30_000) revert LowGas();
        (bool rb, uint256 before) = _balance(token);
        uint256 left; // what actually left Credit
        if (!rb) {
            // an unreadable balance: nothing is sent, so nothing can leave unseen, and the token takes no new escrow
            _disallow(token);
        } else if (fresh || before >= reserved[token] + amount) {
            _tryTransfer(token, to, amount);
            (bool ra, uint256 afterBal) = _balance(token);
            if (!ra) revert UnsupportedToken();
            left = before > afterBal ? before - afterBal : 0;
        }
        // what stays (parked) is still owed, to the claimant now
        _paid(token, left < amount ? left : amount);
        if (left < amount) {
            uint256 parked = amount - left;
            claimable[to][token] += parked;
            // Cash is kept for the claim: all of it when a repayment just brought it in. For any other payout,
            // what the balance holds above the cash already kept (ZC-M-37): a later payout of the same call, or
            // an escrow exit, can't leave on the cash this claim was parked against. A balance that could not be
            // read counts as 0 here, so nothing is kept: cash kept without cash seen behind it would let this
            // claim leave on the cash kept for another one (pre-audit M-A).
            uint256 keep = parked;
            if (!fresh) {
                uint256 spoken = left + reserved[token];
                uint256 free = before > spoken ? before - spoken : 0;
                if (keep > free) keep = free;
            }
            if (keep != 0) {
                reserved[token] += keep;
                reservedOf[to][token] += keep;
            }
            emit Parked(to, token, parked);
        } else if (left > amount && allowedToken[token]) {
            _disallow(token);
            emit SendOverdrawn(token, amount, left);
        }
    }

    function _disallow(address token) internal {
        if (!allowedToken[token]) return;
        allowedToken[token] = false;
        emit TokenAllowed(token, false);
    }

    /// @dev transfer() with PUSH_GAS and at most one word of return data, judged like SafeERC20.trySafeTransfer.
    function _tryTransfer(address token, address to, uint256 amount) internal returns (bool ok) {
        bytes memory data = abi.encodeCall(IERC20.transfer, (to, amount));
        uint256 size;
        uint256 word;
        assembly ("memory-safe") {
            ok := call(PUSH_GAS, token, 0, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            word := mload(0)
        }
        return ok && (size == 0 ? token.code.length > 0 : (size >= 32 && word == 1));
    }

    /// @dev balanceOf(this) with BALANCE_GAS; `ok` false, and `bal` 0, when the read fails.
    function _balance(address token) internal view returns (bool ok, uint256 bal) {
        bytes memory data = abi.encodeCall(IERC20.balanceOf, (address(this)));
        uint256 size;
        assembly ("memory-safe") {
            ok := staticcall(BALANCE_GAS, token, add(data, 0x20), mload(data), 0, 0x20)
            size := returndatasize()
            bal := mload(0)
        }
        ok = ok && size >= 32;
        // a failed read leaves whatever memory held: never a balance
        if (!ok) bal = 0;
    }
}
