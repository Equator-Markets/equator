// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Equator OTC escrow
/// @notice Peer-to-peer token swaps. A maker escrows `sellToken` and asks for `buyToken` at a fixed ratio.
///         Takers fill (fully or pro rata), or propose a counter-offer that escrows their side until the
///         maker accepts it. Every settlement moves both sides in one transaction.
/// @dev    No upgradeability and no admin path to user funds. Pause only blocks new risk (create, fill,
///         counter, accept); cancel and withdraw always work.
contract EquatorOTC is ReentrancyGuard, Ownable2Step, Pausable {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_FEE_BPS = 50; // 0.50% hard cap
    uint16 public constant BPS = 10_000;

    struct Offer {
        address maker;
        address taker; // zero = anyone may fill
        address sellToken;
        address buyToken;
        uint256 sellAmount; // original size, defines the price with buyAmount
        uint256 buyAmount;
        uint256 sellRemaining;
        uint64 expiry;
        bool allowPartial;
        bool open;
    }

    struct Counter {
        uint256 offerId;
        address proposer;
        uint256 sellAmount; // amount of the offer's sellToken the proposer wants
        uint256 buyAmount; // amount of the offer's buyToken the proposer has escrowed
        uint64 expiry;
        bool open;
    }

    uint256 public offerCount;
    uint256 public counterCount;
    mapping(uint256 => Offer) public offers;
    mapping(uint256 => Counter) public counters;

    uint16 public feeBps;
    address public feeRecipient;

    /// @notice Escrow of each token this contract holds for its users. All users' escrow of a token sits in one
    ///         balance: while that balance is under this count (a token that shrank or was clawed back), no new
    ///         escrow of the token is taken, so a new user's escrow never pays for the shortfall (pre-audit M-Q).
    mapping(address => uint256) public owed;
    /// @notice Tokens the owner allows (audit 3 M-04, M-06, M-07): new escrow and every settlement need both of an
    ///         offer's tokens on the list. Exits (cancel, withdrawCounter, claims) work for a delisted token too.
    ///         Unsupported, and never listed: a token with a second address on one ledger, a send or receive
    ///         cooldown, a charge on top of a send, or a forwarder.
    mapping(address => bool) public allowedToken;
    /// @notice Refunds that could not be sent by cancel or withdrawCounter, per user and token (audit 3 M-18).
    ///         They stay counted in `owed` until withdrawClaimable pays them.
    mapping(address => mapping(address => uint256)) public claimable;

    event OfferCreated(
        uint256 indexed id,
        address indexed maker,
        address indexed sellToken,
        address buyToken,
        uint256 sellAmount,
        uint256 buyAmount,
        address taker,
        uint64 expiry,
        bool allowPartial
    );
    event OfferFilled(uint256 indexed id, address indexed taker, uint256 sellAmount, uint256 buyAmount, uint256 fee);
    /// @dev `refunded` is the whole refund: what was sent and what was parked as a claim (see Parked).
    event OfferCancelled(uint256 indexed id, uint256 refunded);
    event CounterProposed(
        uint256 indexed counterId, uint256 indexed offerId, address indexed proposer, uint256 sellAmount, uint256 buyAmount, uint64 expiry
    );
    event CounterAccepted(uint256 indexed counterId, uint256 indexed offerId, uint256 fee);
    event CounterWithdrawn(uint256 indexed counterId);
    event FeeUpdated(uint16 feeBps, address feeRecipient);
    event TokenAllowed(address indexed token, bool allowed);
    event Parked(address indexed to, address indexed token, uint256 amount);

    error ZeroAmount();
    error NoRenounce();
    error SameToken();
    error ZeroAddress();
    error BadExpiry();
    error NotOpen();
    error Expired();
    error NotMaker();
    error NotAllowedTaker();
    error NotProposer();
    error PartialNotAllowed();
    error TooMuch();
    error FeeTooHigh();
    error UnsupportedToken();
    error Short(address token);
    error TokenNotAllowed(address token);
    error NotSelf();

    constructor(address owner_) Ownable(owner_) {
        feeRecipient = owner_;
    }

    // ---------------------------------------------------------------- offers

    function createOffer(
        address sellToken,
        uint256 sellAmount,
        address buyToken,
        uint256 buyAmount,
        address taker,
        uint64 expiry,
        bool allowPartial
    ) external nonReentrant whenNotPaused returns (uint256 id) {
        if (sellAmount == 0 || buyAmount == 0) revert ZeroAmount();
        if (sellToken == buyToken) revert SameToken();
        if (sellToken == address(0) || buyToken == address(0)) revert ZeroAddress();
        _allowed(sellToken, buyToken);
        // The buy token must be a contract now. At an address with no code every fill reverts, so the offer looks
        // safe, until somebody places code there that reports whatever it likes and takes the escrow (ZC-M-01).
        // A buy token whose code can change later (an upgradeable proxy) stays the maker's own trust decision.
        // The same goes for a wallet that delegates to code (EIP-7702): its owner can point it at other code
        // whenever they like. Such an address holds 23 bytes that start with 0xef0100, which no contract can
        // (pre-audit M-R).
        uint256 size = buyToken.code.length;
        if (size == 0) revert UnsupportedToken();
        if (size == 23) {
            bytes32 head;
            assembly ("memory-safe") {
                mstore(0, 0)
                extcodecopy(buyToken, 0, 0, 3)
                head := mload(0)
            }
            if (bytes3(head) == 0xef0100) revert UnsupportedToken();
        }
        if (expiry <= block.timestamp) revert BadExpiry();

        _pullExact(sellToken, msg.sender, sellAmount, true);

        id = ++offerCount;
        offers[id] = Offer({
            maker: msg.sender,
            taker: taker,
            sellToken: sellToken,
            buyToken: buyToken,
            sellAmount: sellAmount,
            buyAmount: buyAmount,
            sellRemaining: sellAmount,
            expiry: expiry,
            allowPartial: allowPartial,
            open: true
        });
        emit OfferCreated(id, msg.sender, sellToken, buyToken, sellAmount, buyAmount, taker, expiry, allowPartial);
    }

    /// @notice Take `sellTake` of the maker's token, paying the pro-rata buy amount (rounded up for the maker).
    ///         On an offer that allows partial fills, a `sellTake` above what is left takes what is left, at the
    ///         same price: a small fill by somebody else, just before, does not make this one revert. The
    ///         OfferFilled event carries the amounts that moved.
    function fill(uint256 id, uint256 sellTake) external nonReentrant whenNotPaused returns (uint256 buyDue) {
        Offer storage o = offers[id];
        if (!o.open) revert NotOpen();
        if (block.timestamp >= o.expiry) revert Expired();
        if (o.taker != address(0) && o.taker != msg.sender) revert NotAllowedTaker();
        _allowed(o.sellToken, o.buyToken);
        if (sellTake == 0) revert ZeroAmount();
        if (sellTake > o.sellRemaining) {
            if (!o.allowPartial) revert TooMuch();
            sellTake = o.sellRemaining;
        }
        if (!o.allowPartial && sellTake != o.sellRemaining) revert PartialNotAllowed();

        buyDue = quote(id, sellTake);
        o.sellRemaining -= sellTake;
        if (o.sellRemaining == 0) o.open = false;

        // not new escrow: it is paid on to the maker in this call
        _pullExact(o.buyToken, msg.sender, buyDue, false);
        uint256 fee = _payOut(o.buyToken, o.maker, buyDue);
        _send(o.sellToken, msg.sender, sellTake);
        emit OfferFilled(id, msg.sender, sellTake, buyDue, fee);
    }

    /// @notice Maker closes the offer and gets back whatever is unfilled. Works when paused, after expiry and for
    ///         a delisted token. The offer closes even when the refund can't be sent: it is then parked as a claim
    ///         (withdrawClaimable), so a token that refuses the send can't hold the offer open (audit 3 M-18).
    function cancel(uint256 id) external nonReentrant {
        Offer storage o = offers[id];
        if (o.maker != msg.sender) revert NotMaker();
        if (!o.open) revert NotOpen();
        uint256 refund = o.sellRemaining;
        o.sellRemaining = 0;
        o.open = false;
        _sendOrPark(o.sellToken, o.maker, refund);
        emit OfferCancelled(id, refund);
    }

    // ---------------------------------------------------------------- counter-offers

    /// @notice Propose a different price on an open offer. Your `buyAmount` of the offer's buyToken is escrowed.
    function proposeCounter(uint256 offerId, uint256 sellAmount, uint256 buyAmount, uint64 expiry)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 cid)
    {
        Offer storage o = offers[offerId];
        if (!o.open) revert NotOpen();
        if (block.timestamp >= o.expiry) revert Expired();
        if (o.taker != address(0) && o.taker != msg.sender) revert NotAllowedTaker();
        _allowed(o.sellToken, o.buyToken);
        if (sellAmount == 0 || buyAmount == 0) revert ZeroAmount();
        if (sellAmount > o.sellRemaining) revert TooMuch();
        if (!o.allowPartial && sellAmount != o.sellRemaining) revert PartialNotAllowed();
        if (expiry <= block.timestamp) revert BadExpiry();

        _pullExact(o.buyToken, msg.sender, buyAmount, true);

        cid = ++counterCount;
        counters[cid] = Counter({
            offerId: offerId,
            proposer: msg.sender,
            sellAmount: sellAmount,
            buyAmount: buyAmount,
            expiry: expiry,
            open: true
        });
        emit CounterProposed(cid, offerId, msg.sender, sellAmount, buyAmount, expiry);
    }

    /// @notice Maker accepts a counter: both escrows settle at once. A counter for more than the offer has left
    ///         (it was filled from since the counter was made) settles on what is left at the counter's own price,
    ///         rounded up for the maker, and the unused part of the proposer's escrow goes back to the proposer: a
    ///         small fill can't void the counter. The counter then records the amounts that settled.
    function acceptCounter(uint256 cid) external nonReentrant whenNotPaused {
        Counter storage c = counters[cid];
        if (!c.open) revert NotOpen();
        if (block.timestamp >= c.expiry) revert Expired();
        Offer storage o = offers[c.offerId];
        if (o.maker != msg.sender) revert NotMaker();
        if (!o.open) revert NotOpen();
        _allowed(o.sellToken, o.buyToken);

        uint256 sell = c.sellAmount;
        uint256 buy = c.buyAmount;
        uint256 back;
        if (sell > o.sellRemaining) {
            uint256 left = o.sellRemaining;
            uint256 due = Math.mulDiv(buy, left, sell, Math.Rounding.Ceil);
            back = buy - due;
            sell = left;
            buy = due;
            c.sellAmount = sell;
            c.buyAmount = buy;
        }
        c.open = false;
        o.sellRemaining -= sell;
        if (o.sellRemaining == 0) o.open = false;

        uint256 fee = _payOut(o.buyToken, o.maker, buy);
        if (back != 0) _send(o.buyToken, c.proposer, back);
        _send(o.sellToken, c.proposer, sell);
        emit CounterAccepted(cid, c.offerId, fee);
    }

    /// @notice Proposer takes their escrow back. Works any time before acceptance, including when paused and for a
    ///         delisted token. The counter closes even when the refund can't be sent (parked, audit 3 M-18).
    function withdrawCounter(uint256 cid) external nonReentrant {
        Counter storage c = counters[cid];
        if (c.proposer != msg.sender) revert NotProposer();
        if (!c.open) revert NotOpen();
        c.open = false;
        _sendOrPark(offers[c.offerId].buyToken, c.proposer, c.buyAmount);
        emit CounterWithdrawn(cid);
    }

    /// @notice Withdraw a refund that cancel or withdrawCounter could not send. What left the contract is taken
    ///         off the claim: when the token moves only part of the send, or credits its sender on a transfer, the
    ///         rest stays claimable. A claim is never written off for a send that did not happen, and a token that
    ///         takes less than the amount from its sender can't lock it (as in the Pool and Credit). Reverts when
    ///         nothing moved.
    function withdrawClaimable(address token, address to, uint256 amount) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 c = claimable[msg.sender][token];
        if (amount == 0 || amount > c) revert TooMuch();
        claimable[msg.sender][token] = c - amount;
        uint256 left = _out(token, to, amount);
        if (left < amount) claimable[msg.sender][token] += amount - left;
    }

    // ---------------------------------------------------------------- views

    /// @notice Buy-token amount due for taking `sellTake` of offer `id`, rounded up in the maker's favour.
    function quote(uint256 id, uint256 sellTake) public view returns (uint256) {
        Offer storage o = offers[id];
        return Math.mulDiv(sellTake, o.buyAmount, o.sellAmount, Math.Rounding.Ceil);
    }

    function getOffer(uint256 id) external view returns (Offer memory) {
        return offers[id];
    }

    function getCounter(uint256 cid) external view returns (Counter memory) {
        return counters[cid];
    }

    // ---------------------------------------------------------------- admin

    function setFee(uint16 feeBps_, address feeRecipient_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        // the escrow itself can't hold fees: a fee sent to it would have no owner (as EquatorCredit, ZC-L-02)
        if (feeRecipient_ == address(0) || feeRecipient_ == address(this)) revert ZeroAddress();
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
        emit FeeUpdated(feeBps_, feeRecipient_);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    // ---------------------------------------------------------------- internal

    /// @dev Pull exactly `amount`; rejects fee-on-transfer and other tokens that deliver less, and a token that
    ///      takes more than `amount` from the payer (a charge on top, ZC-M-07: refused before any escrow is taken).
    ///      With `fresh` (new escrow), refused while the contract holds less of the token than it owes (pre-audit
    ///      M-Q).
    function _pullExact(address token, address from, uint256 amount, bool fresh) internal {
        uint256 before = IERC20(token).balanceOf(address(this));
        if (fresh && before < owed[token]) revert Short(token);
        uint256 payerBefore = IERC20(token).balanceOf(from);
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert UnsupportedToken();
        uint256 payerAfter = IERC20(token).balanceOf(from);
        if (payerBefore < payerAfter || payerBefore - payerAfter != amount) revert UnsupportedToken();
        owed[token] += amount;
    }

    /// @dev Send `amount` out of the shared balance for a settlement: all of it or nothing. Reverts like _out, and
    ///      with UnsupportedToken when less than `amount` left the balance, so a fill or an accepted counter is undone
    ///      as a whole and nobody pays for a part.
    function _send(address token, address to, uint256 amount) internal {
        if (_out(token, to, amount) != amount) revert UnsupportedToken();
    }

    /// @dev Send `amount` out of the shared balance and book what left it, at most `amount`; returns that. Reverts
    ///      with Short when the balance is below `amount`, and with UnsupportedToken when nothing left the balance
    ///      (audit 3 M-20: a send that moves nothing must not be booked), or when the token took more than `amount`
    ///      and the rest would come out of other users' escrow (pre-audit M-Q, as EquatorCredit ZC-M-03). A surplus
    ///      in the balance, above what is owed, may pay such a charge (ZC-M-07): anyone can add one before an exit.
    ///      Less than `amount` leaves when the token moves only part, or credits its sender on a transfer: the
    ///      caller decides what that means (_send refuses it, a claim keeps the rest).
    function _out(address token, address to, uint256 amount) internal returns (uint256 left) {
        uint256 before = IERC20(token).balanceOf(address(this));
        if (before < amount) revert Short(token);
        IERC20(token).safeTransfer(to, amount);
        uint256 after_ = IERC20(token).balanceOf(address(this));
        if (after_ >= before) revert UnsupportedToken();
        left = before - after_;
        uint256 o = owed[token];
        if (left > amount) {
            if (after_ < (o > amount ? o - amount : 0)) revert UnsupportedToken();
            left = amount;
        }
        owed[token] = o > left ? o - left : 0;
    }

    /// @dev A refund: sent when it can be, else parked as a claim for `to`, still counted in `owed` (audit 3 M-18).
    ///      The record always closes. Whatever the token answers, what left the balance is measured: that part is
    ///      sent, and only the rest is parked (ZC-M-31: a token that moves the funds and answers false is not paid
    ///      twice). A send that reverts, moves nothing, or would take more than the refund out of other users'
    ///      escrow is undone and parked whole (ZC-M-29): the claim can then be withdrawn to another address.
    function _sendOrPark(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        uint256 left;
        try this.refundOut(token, to, amount) returns (uint256 sent) {
            left = sent;
        } catch {}
        if (left < amount) {
            claimable[to][token] += amount - left;
            emit Parked(to, token, amount - left);
        }
    }

    /// @notice Only this contract calls it, from cancel and withdrawCounter: the refund send runs in a call of its
    ///         own, so that a send the checks refuse is undone as a whole and parked instead (ZC-M-29).
    /// @return left What left the balance and is booked as sent, at most `amount`. 0 while the balance is short.
    function refundOut(address token, address to, uint256 amount) external returns (uint256 left) {
        if (msg.sender != address(this)) revert NotSelf();
        uint256 before = IERC20(token).balanceOf(address(this));
        if (before < amount) return 0;
        IERC20(token).trySafeTransfer(to, amount); // the answer is not used: what left is measured
        uint256 after_ = IERC20(token).balanceOf(address(this));
        left = before > after_ ? before - after_ : 0;
        uint256 o = owed[token];
        if (left > amount) {
            // the token took more than the refund: only a surplus may pay that, never other users' escrow
            if (after_ < (o > amount ? o - amount : 0)) revert UnsupportedToken();
            left = amount;
        }
        owed[token] = o > left ? o - left : 0;
    }

    /// @dev Both tokens of an offer must be on the owner's list.
    function _allowed(address a, address b) internal view {
        if (!allowedToken[a]) revert TokenNotAllowed(a);
        if (!allowedToken[b]) revert TokenNotAllowed(b);
    }

    /// @notice Allow or delist tokens. Delisting stops new escrow and settlements; exits keep working.
    function setAllowedTokens(address[] calldata tokens, bool allowed) external onlyOwner {
        for (uint256 i; i < tokens.length; ++i) {
            allowedToken[tokens[i]] = allowed;
            emit TokenAllowed(tokens[i], allowed);
        }
    }

    /// @dev Pay out escrowed `amount` of `token` to the maker, less the fee.
    function _payOut(address token, address maker, uint256 amount) internal returns (uint256 fee) {
        fee = (amount * feeBps) / BPS;
        if (fee > 0) _send(token, feeRecipient, fee);
        _send(token, maker, amount - fee);
    }

    /// @notice Ownership can't be given up: a contract with no owner could never be unpaused again (audit N-04).
    function renounceOwnership() public pure override {
        revert NoRenounce();
    }
}
