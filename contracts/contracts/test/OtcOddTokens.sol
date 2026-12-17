// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IOtcLike {
    function cancel(uint256 id) external;
    function withdrawClaimable(address token, address to, uint256 amount) external;
}

/// @dev A listed token whose issuer changes how it transfers after escrow is taken (Zero Cool fix review, ZC-M-07,
///      ZC-M-29, ZC-M-31). Every rule is off at the start, so it lists and deposits like a plain token. Rules apply
///      to `transfer` only (what the OTC uses to pay out), per recipient or for every recipient.
contract RuleToken is ERC20 {
    uint8 private immutable _dec;
    address public immutable issuer;

    // rules for one recipient (ZC-M-29) and for every recipient
    mapping(address => bool) public silentTo; // returns true, moves nothing
    mapping(address => uint256) public topBpsTo; // charges the sender this much on top of the amount
    mapping(address => bool) public lieTo; // moves the funds, returns false
    mapping(address => bool) public revertTo; // reverts
    mapping(address => uint256) public partBpsTo; // moves only this share of the amount, returns true
    uint256 public topBps; // charge on top for every sender
    bool public topContractsOnly; // ... only when the sender is a contract
    uint256 public topAbove; // ... only when the sender holds more than this (0 = no threshold)
    bool public lie; // every transfer moves the funds and returns false
    bool public burnGas; // every transfer burns all the gas it is given
    uint256 public giftBps; // every transfer credits its sender this share of the amount: the sender is debited less
    address public hookOtc; // when set: a transfer calls back into the OTC (a reentrancy attempt)
    uint256 public hookMode;
    bool public hookHit;
    bytes public hookResult;

    constructor(uint8 d) ERC20("Rule", "RULE") {
        _dec = d;
        issuer = msg.sender;
    }

    function decimals() public view override returns (uint8) { return _dec; }
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function claw(address from, uint256 amt) external { _burn(from, amt); }
    function setSilentTo(address a, bool on) external { silentTo[a] = on; }
    function setTopTo(address a, uint256 bps) external { topBpsTo[a] = bps; }
    function setLieTo(address a, bool on) external { lieTo[a] = on; }
    function setRevertTo(address a, bool on) external { revertTo[a] = on; }
    function setPartTo(address a, uint256 bps) external { partBpsTo[a] = bps; }
    function setTop(uint256 bps, bool contractsOnly, uint256 above) external { topBps = bps; topContractsOnly = contractsOnly; topAbove = above; }
    function setLie(bool on) external { lie = on; }
    function setBurnGas(bool on) external { burnGas = on; }
    function setGift(uint256 bps) external { giftBps = bps; }
    function setHook(address otc, uint256 mode) external { hookOtc = otc; hookMode = mode; hookHit = false; delete hookResult; }

    function transfer(address to, uint256 v) public override returns (bool) {
        address from = msg.sender;
        if (burnGas) { while (true) {} }
        require(!revertTo[to], "blocked");
        if (silentTo[to]) return true;
        uint256 bps = topBpsTo[to];
        if (bps == 0 && topBps != 0 && (!topContractsOnly || from.code.length != 0) && (topAbove == 0 || balanceOf(from) > topAbove)) bps = topBps;
        if (bps != 0) _transfer(from, issuer, (v * bps) / 10_000);
        uint256 part = partBpsTo[to];
        _transfer(from, to, part == 0 ? v : (v * part) / 10_000);
        if (giftBps != 0) _mint(from, (v * giftBps) / 10_000);
        if (hookOtc != address(0) && from == hookOtc) {
            hookHit = true;
            bool ok;
            bytes memory out;
            if (hookMode == 1) (ok, out) = hookOtc.call(abi.encodeCall(IOtcLike.cancel, (1)));
            else if (hookMode == 2) (ok, out) = hookOtc.call(abi.encodeCall(IOtcLike.withdrawClaimable, (address(this), to, 1)));
            else if (hookMode == 3) (ok, out) = hookOtc.call(abi.encodeWithSignature("refundOut(address,address,uint256)", address(this), to, v));
            hookResult = out;
            require(!ok, "reentered");
        }
        return !(lie || lieTo[to]);
    }
}

/// @dev A maker contract that sends part of a refund straight back to the OTC while it receives it (a token with a
///      receive hook would let it): the measured send must book only what stayed out.
contract BounceToken is ERC20 {
    address public otc;
    uint256 public backBps;
    constructor() ERC20("Bounce", "BNC") {}
    function mint(address to, uint256 amt) external { _mint(to, amt); }
    function setBounce(address otc_, uint256 bps) external { otc = otc_; backBps = bps; }
    function transfer(address to, uint256 v) public override returns (bool) {
        _transfer(msg.sender, to, v);
        if (msg.sender == otc && backBps != 0) _transfer(to, otc, (v * backBps) / 10_000);
        return true;
    }
}
