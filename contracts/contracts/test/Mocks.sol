// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockERC20 is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
}

/// @dev Burns 1% on every transfer, to prove the escrow rejects it.
contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 burn = value / 100;
            super._update(from, address(0), burn);
            value -= burn;
        }
        super._update(from, to, value);
    }
}

/// @dev Minimal Uniswap v3 pool stub: a fixed average tick over any window.
contract MockV3Pool {
    address public token0;
    address public token1;
    int24 public avgTick;
    int24 public recentTick; // average over windows of 5 minutes or less
    int24 public slowTick; // average over windows of 30 minutes or more, once setSlowTick was called
    bool public slow;
    constructor(address t0, address t1, int24 tick_) { token0 = t0; token1 = t1; avgTick = tick_; recentTick = tick_; }
    function setTick(int24 t) external { avgTick = t; recentTick = t; slow = false; spotSet = false; quarters = false; }
    function setTicks(int24 avg, int24 recent) external { avgTick = avg; recentTick = recent; slow = false; spotSet = false; quarters = false; }
    function setSlowTick(int24 t) external { slowTick = t; slow = true; }
    int24 public spotTick; // the current tick (slot0), once setSpot was called; else the recent tick
    bool public spotSet;
    function setSpot(int24 t) external { spotTick = t; spotSet = true; }
    /// @dev The Uniswap v3 layout; the first two words are the same in Aerodrome Slipstream and Ramses.
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, spotSet ? spotTick : recentTick, 0, 1, 1, 0, true);
    }
    int24[4] public quarter; // mean tick over each 30 s of the last 2 minutes, oldest first, once setQuarters was called
    bool public quarters;
    function setQuarters(int24[4] calldata q) external { quarter = q; quarters = true; }
    uint128 public liquidity; // in-range liquidity over every window; 0 = the accumulator never moves
    function setLiquidity(uint128 l) external { liquidity = l; }
    function observe(uint32[] calldata ago) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](ago.length);
        s = new uint160[](ago.length);
        // cumulative ticks counted back from now, so (c[now] - c[ago]) / ago is the average over that window
        for (uint256 i; i < ago.length; ++i) {
            int24 t = ago[i] <= 300 ? recentTick : (slow && ago[i] >= 1800 ? slowTick : avgTick);
            c[i] = -int56(t) * int56(uint56(ago[i]));
            if (quarters && ago[i] <= 120) {
                // the last 2 minutes quarter by quarter, newest first
                int56 sum;
                for (uint32 j; j < 4; ++j) {
                    uint32 from = j * 30;
                    if (ago[i] <= from) break;
                    uint32 len = ago[i] - from > 30 ? 30 : ago[i] - from;
                    sum += int56(quarter[3 - j]) * int56(uint56(len));
                }
                c[i] = -sum;
            }
            // seconds per liquidity counted back the same way: (s[now] - s[ago]) = ago * 2^128 / liquidity
            if (liquidity != 0) s[i] = uint160((uint256(1) << 159) - (uint256(ago[i]) << 128) / liquidity);
        }
    }
}

/// @dev Refuses transfers to one address, like a USDC blocklist.
contract BlocklistToken is ERC20 {
    address public blocked;
    constructor() ERC20("Blocky USD", "BUSD") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function block_(address a) external { blocked = a; }
    function _update(address from, address to, uint256 value) internal override {
        require(to != blocked, "blocked");
        super._update(from, to, value);
    }
}

/// @dev Rehearsal stand-in for a Uniswap v3 TWAP: same observe() shape, tick set by its owner only.
///      Used with worthless test tokens on mainnet rehearsals, where no real pool exists. Never for real tokens.
contract RehearsalTwapPool {
    address public immutable token0;
    address public immutable token1;
    address public immutable owner;
    int24 public avgTick;
    int24 public recentTick; // average over windows of 5 minutes or less
    constructor(address t0, address t1, int24 tick_, address owner_) { token0 = t0; token1 = t1; avgTick = tick_; recentTick = tick_; owner = owner_; }
    function setTick(int24 t) external { require(msg.sender == owner, "owner"); avgTick = t; recentTick = t; }
    function setTicks(int24 avg, int24 recent) external { require(msg.sender == owner, "owner"); avgTick = avg; recentTick = recent; }
    function observe(uint32[] calldata ago) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](ago.length);
        s = new uint160[](ago.length);
        for (uint256 i; i < ago.length; ++i) c[i] = -int56(ago[i] <= 300 ? recentTick : avgTick) * int56(uint56(ago[i]));
    }
    /// @dev The current tick, in the first two words as in every v3-style pool.
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, recentTick, 0, 1, 1, 0, true);
    }
}

/// @dev Minimal Multicall3 `aggregate3` for local keeper runs (Elysium has the canonical Multicall3).
contract MiniMulticall3 {
    struct Call3 { address target; bool allowFailure; bytes callData; }
    struct Result { bool success; bytes returnData; }
    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory r) {
        r = new Result[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            (r[i].success, r[i].returnData) = calls[i].target.call(calls[i].callData);
            require(calls[i].allowFailure || r[i].success, "Multicall3: call failed");
        }
    }
}

/// @dev Stand-ins for contracts that already exist at fixed addresses. scripts/prod-local.js plants their code
///      at the Elysium addresses with hardhat_setCode, so their state is set after the code is in place.
contract PlantedToken is ERC20("Planted", "PLANT") {
    uint8 private _dec;
    function init(uint8 d) external { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function deposit() external payable { _mint(msg.sender, msg.value); }
}

contract PlantedV3Pool {
    address public token0;
    address public token1;
    int24 public tick;
    uint16 public cardinality;
    uint16 public cardinalityNext;
    function init(address t0, address t1, int24 tick_, uint16 cardinality_) external {
        token0 = t0; token1 = t1; tick = tick_; cardinality = cardinality_; cardinalityNext = cardinality_;
    }
    function observe(uint32[] calldata ago) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](ago.length);
        s = new uint160[](ago.length);
        for (uint256 i; i < ago.length; ++i) c[i] = -int56(tick) * int56(uint56(ago[i]));
    }
    /// @dev The Ramses layout; cardinalityNext is word 4 in Uniswap's and Aerodrome's too.
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint32, bool) {
        return (0, tick, 0, cardinality, cardinalityNext, 0, true);
    }
    function increaseObservationCardinalityNext(uint16 n) external {
        if (n > cardinalityNext) cardinalityNext = n;
    }
    /// @dev In-range liquidity, read by deploy-production.js for the keeper-free route's floor (ZC-M-04).
    function liquidity() external pure returns (uint128) {
        return 1e18;
    }
}

/// @dev Moves the balance as asked and then returns false (audit ZC-M-06).
contract LyingToken is ERC20 {
    bool public lie;
    constructor() ERC20("Liar", "LIE") {}
    function decimals() public pure override returns (uint8) { return 18; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setLie(bool on) external { lie = on; }
    function transfer(address to, uint256 v) public override returns (bool) {
        super.transfer(to, v);
        return !lie;
    }
}

/// @dev Plain until its owner turns on a send tax, paid by the sender on top of the amount (audit ZC-M-03/M-05).
contract SendTaxToken is ERC20 {
    uint256 public taxBps;
    address public immutable taxTo;
    constructor() ERC20("Tax", "TAX") { taxTo = msg.sender; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setTax(uint256 bps) external { taxBps = bps; }
    function _update(address from, address to, uint256 value) internal override {
        if (taxBps != 0 && from != address(0) && to != address(0) && to != taxTo) {
            super._update(from, taxTo, (value * taxBps) / 10_000);
        }
        super._update(from, to, value);
    }
}

/// @dev Burns all the gas it is given on transfer once switched on (audit ZC-M-07).
contract GasBurnToken is ERC20 {
    bool public burn;
    constructor() ERC20("Burn", "BURN") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setBurn(bool on) external { burn = on; }
    function transfer(address to, uint256 v) public override returns (bool) {
        if (burn) { while (true) {} }
        return super.transfer(to, v);
    }
}

/// @dev A plain token whose issuer can take tokens back from any holder (a clawback, or a negative rebase): the
///      holder's balance shrinks with no transfer out of it (audit ZC-M-03/M-05, passive shortfall).
contract ClawbackToken is ERC20 {
    uint8 private immutable _dec;
    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function claw(address from, uint256 amt) external { _burn(from, amt); }
}

/// @dev An on-chain USD price feed with the Chainlink aggregator interface (a RedStone push feed).
contract MockFeed {
    uint8 public immutable decimals;
    int256 public answer;
    uint256 public updatedAt;
    bool public broken;
    constructor(uint8 d, int256 a) { decimals = d; answer = a; updatedAt = block.timestamp; }
    function set(int256 a) external { answer = a; updatedAt = block.timestamp; }
    function setAt(int256 a, uint256 t) external { answer = a; updatedAt = t; }
    function setBroken(bool b) external { broken = b; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!broken, "feed down");
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// @dev MockFeed without a constructor or immutables, to plant at a fixed address with hardhat_setCode.
contract PlantedFeed {
    uint8 public decimals;
    int256 public answer;
    uint256 public updatedAt;
    function init(uint8 d, int256 a) external { decimals = d; answer = a; updatedAt = block.timestamp; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// @dev The issuer can freeze a holder (no send from or to it) and cap the size of one transfer (ZC-M-10, M-15).
contract FreezeToken is ERC20 {
    uint8 internal immutable _dec;
    mapping(address => bool) public frozen;
    uint256 public cap;
    constructor(uint8 d) ERC20("Freeze", "FRZ") { _dec = d; }
    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function claw(address from, uint256 amt) external { _burn(from, amt); }
    function freeze(address a, bool on) external { frozen[a] = on; }
    function setCap(uint256 c) external { cap = c; }
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            require(!frozen[from] && !frozen[to], "frozen");
            require(cap == 0 || value <= cap, "cap");
        }
        super._update(from, to, value);
    }
}

/// @dev Adds the sender's "yield" to the sender on every send: the sender is debited less than the amount (ZC-M-07).
contract YieldOnSendToken is ERC20 {
    uint256 public yield_;
    constructor() ERC20("Yield", "YLD") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setYield(uint256 y) external { yield_ = y; }
    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0) && yield_ != 0) _mint(from, yield_);
    }
}

/// @dev balanceOf can be made too heavy for a gas-limited read, and transfer can move the funds and return false
///      (ZC-M-09). `blindAfterSend` makes balanceOf heavy from the next transfer on.
contract BlindToken is ERC20 {
    bool public heavy;
    bool public lie;
    bool public blindAfterSend;
    mapping(address => bool) public frozen;
    constructor() ERC20("Blind", "BLND") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function claw(address from, uint256 amt) external { _burn(from, amt); }
    function freeze(address a, bool on) external { frozen[a] = on; }
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) require(!frozen[from] && !frozen[to], "frozen");
        super._update(from, to, value);
    }
    function set(bool heavy_, bool lie_, bool blindAfterSend_) external { heavy = heavy_; lie = lie_; blindAfterSend = blindAfterSend_; }
    function balanceOf(address a) public view override returns (uint256) {
        if (heavy) {
            bytes32 h;
            for (uint256 i; i < 2_000; ++i) h = keccak256(abi.encode(h, i));
        }
        return super.balanceOf(a);
    }
    function transfer(address to, uint256 v) public override returns (bool) {
        _transfer(msg.sender, to, v);
        if (blindAfterSend) heavy = true;
        return !lie;
    }
}

/// @dev A feed that answers whatever bytes it was given, for each of its two calls (ZC-L-24, L-25).
contract RawFeed {
    bytes public round;
    bytes public dec;
    function set(bytes calldata round_, bytes calldata dec_) external { round = round_; dec = dec_; }
    fallback() external {
        bytes memory out = msg.sig == 0x313ce567 ? dec : round;
        assembly { return(add(out, 0x20), mload(out)) }
    }
}

/// @dev A feed that answers normally until `burn` is set, then uses up all the gas it is given (internal audit A-7).
contract GasBurnFeed {
    uint8 public constant DEC = 8;
    int256 public answer;
    uint256 public updatedAt;
    bool public burn;
    constructor(int256 a) { answer = a; updatedAt = block.timestamp; }
    function set(int256 a) external { answer = a; updatedAt = block.timestamp; }
    function setBurn(bool b) external { burn = b; }
    function decimals() external view returns (uint8) {
        if (burn) { uint256 i; while (true) { i = uint256(keccak256(abi.encode(i))); } }
        return DEC;
    }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

/// @dev A pool that serves only `history` seconds of observations, like one whose observation ring was not grown:
///      a longer window reverts with Uniswap's "OLD" (pre-audit M-C, M-F).
contract ShortHistoryPool {
    address public token0;
    address public token1;
    int24 public tick;
    uint32 public history;
    constructor(address t0, address t1, int24 tick_, uint32 history_) { token0 = t0; token1 = t1; tick = tick_; history = history_; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, tick, 0, 1, 1, 0, true);
    }
    function observe(uint32[] calldata ago) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](ago.length);
        s = new uint160[](ago.length);
        for (uint256 i; i < ago.length; ++i) {
            require(ago[i] <= history, "OLD");
            c[i] = -int56(tick) * int56(uint56(ago[i]));
        }
    }
}

/// @dev Once bricked, balanceOf and every transfer revert: a broken upgrade or a kill switch (pre-audit M-U).
contract BrickToken is ERC20 {
    bool public bricked;
    constructor() ERC20("Brick", "BRK") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setBricked(bool on) external { bricked = on; }
    function balanceOf(address a) public view override returns (uint256) {
        require(!bricked, "bricked");
        return super.balanceOf(a);
    }
    function _update(address from, address to, uint256 value) internal override {
        require(!bricked, "bricked");
        super._update(from, to, value);
    }
}

/// @dev Once stuck, transfer reports success and moves nothing (pre-audit M-M).
contract NoSendToken is ERC20 {
    bool public stuck;
    constructor() ERC20("NoSend", "NOS") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setStuck(bool on) external { stuck = on; }
    function transfer(address to, uint256 v) public override returns (bool) {
        if (!stuck) _transfer(msg.sender, to, v);
        return true;
    }
}

/// @dev What a wallet delegates to under EIP-7702: an account implementation with no token functions, so every
///      transferFrom on the wallet reverts, as on an address with no code (pre-audit M-R).
contract InertAccount {
    function ping() external pure returns (uint256) { return 1; }
}

/// @dev A fake token: transferFrom credits the receiver and moves nothing. What the holder of a delegated wallet
///      could point it at later (pre-audit M-R).
contract FakeToken {
    mapping(address => uint256) public balanceOf;
    function transferFrom(address, address to, uint256 v) external returns (bool) {
        balanceOf[to] += v;
        return true;
    }
}
