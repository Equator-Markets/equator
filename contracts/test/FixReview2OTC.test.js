// Zero Cool fix review of audit 3 (commit cd3ee5b6): the three open OTC findings, ZC-M-07, ZC-M-29 and ZC-M-31.
// Each block follows the scenario of the finding. The token is listed while it is plain and changes afterwards, as a
// listed proxy token could (USDC and KNTQ are bridge beacon proxies, WHYPE is an upgradeable proxy).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 6) => ethers.parseUnits(String(n), d);

describe("Fix review 2: OTC sends are measured, and a refund the checks refuse is parked", () => {
  let otc, T, usdc, owner, makerA, makerB, proposer, third, second, feeTo, exp;

  beforeEach(async () => {
    [owner, makerA, makerB, proposer, third, second, feeTo] = await ethers.getSigners();
    usdc = await (await ethers.getContractFactory("MockERC20")).deploy("USD Coin", "USDC", 6);
    T = await (await ethers.getContractFactory("RuleToken")).deploy(6);
    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([T.target, usdc.target], true);
    await otc.setFee(25, feeTo.address); // the live fee
    for (const s of [makerA, makerB, proposer, third, second]) {
      await T.mint(s.address, u(1000));
      await usdc.mint(s.address, u(100000));
      await T.connect(s).approve(otc.target, ethers.MaxUint256);
      await usdc.connect(s).approve(otc.target, ethers.MaxUint256);
    }
    exp = (await time.latest()) + 3600;
  });

  const sellT = (who, amt = 100) => otc.connect(who).createOffer(T.target, u(amt), usdc.target, u(amt), ethers.ZeroAddress, exp, true);
  const buyT = (who, amt = 100) => otc.connect(who).createOffer(usdc.target, u(amt), T.target, u(amt), ethers.ZeroAddress, exp, true);
  const bal = (a) => T.balanceOf(a.address ?? a.target ?? a);
  /** balance of T in the OTC less what it owes: never negative unless the token itself took funds away */
  const surplus = async () => (await T.balanceOf(otc.target)) - (await otc.owed(T.target));
  /** owed must equal the open escrow plus the parked claims */
  const booksMatch = async (claimers) => {
    let open = 0n;
    for (let i = 1; i <= Number(await otc.offerCount()); i++) { const o = await otc.getOffer(i); if (o.open && o.sellToken === T.target) open += o.sellRemaining; }
    for (let i = 1; i <= Number(await otc.counterCount()); i++) { const c = await otc.getCounter(i); if (c.open && (await otc.getOffer(c.offerId)).buyToken === T.target) open += c.buyAmount; }
    for (const c of claimers) open += await otc.claimable(c.address, T.target);
    expect(await otc.owed(T.target)).to.equal(open);
  };
  /** two makers escrow 100 T each (offers 1, 2), and a proposer escrows 90 T in counter 1 on offer 3, which buys T */
  const threeEscrows = async () => {
    await sellT(makerA);
    await sellT(makerB);
    await buyT(third); // offer 3: sells 100 USDC for 100 T
    await otc.connect(proposer).proposeCounter(3, u(90), u(90), exp);
    expect(await bal(otc)).to.equal(u(290));
    expect(await otc.owed(T.target)).to.equal(u(290));
  };

  describe("ZC-M-07: a surplus may pay a token's charge on top; other users' escrow never does", () => {
    it("a listed token starts to charge 1% on top: with a surplus of 50, every exit pays out in full", async () => {
      await threeEscrows();
      await T.setTop(100, false, 0);
      await T.connect(third).transfer(otc.target, u(50)); // costs the third party 50.5; the OTC holds 340 against 290
      expect(await surplus()).to.equal(u(50));

      // cancel: maker A gets 100, the 1 T charge comes out of the surplus
      const a0 = await bal(makerA);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "OfferCancelled").withArgs(1, u(100)).and.not.to.emit(otc, "Parked");
      expect((await bal(makerA)) - a0).to.equal(u(100));
      expect(await surplus()).to.equal(u(49));
      // withdrawCounter: the proposer gets 90, the 0.9 T charge comes out of the surplus
      const p0 = await bal(proposer);
      await expect(otc.connect(proposer).withdrawCounter(1)).to.not.emit(otc, "Parked");
      expect((await bal(proposer)) - p0).to.equal(u(90));
      expect(await surplus()).to.equal(u(48.1));
      // fill: the taker gets 100 T
      const t0 = await bal(second);
      await otc.connect(second).fill(2, u(100));
      expect((await bal(second)) - t0).to.equal(u(100));
      expect(await surplus()).to.equal(u(47.1));
      expect(await otc.owed(T.target)).to.equal(0);
      await booksMatch([makerA, makerB, proposer]);
    });

    it("acceptCounter pays out with a surplus too (maker's proceeds, the fee and the proposer's side)", async () => {
      await threeEscrows();
      await T.setTop(100, false, 0);
      await T.connect(second).transfer(otc.target, u(50));
      // offer 3 sells USDC for T; the proposer's 90 T go to the maker (third), less the 25 bps fee
      const m0 = await bal(third);
      await otc.connect(third).acceptCounter(1);
      expect((await bal(third)) - m0).to.equal(u(90) - (u(90) * 25n) / 10000n);
      expect(await bal(feeTo)).to.equal((u(90) * 25n) / 10000n);
      expect(await otc.owed(T.target)).to.equal(u(200));
      expect(await surplus()).to.equal(u(50) - u(0.9)); // 1% on the two sends, 89.775 + 0.225
    });

    it("no surplus: a settlement is refused, and a cancel closes the offer and parks the refund", async () => {
      await threeEscrows();
      await T.setTop(100, false, 0);
      await expect(otc.connect(second).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      await expect(otc.connect(third).acceptCounter(1)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // the refund would take 1 T from maker B and the proposer: it is undone and parked whole
      const a0 = await bal(makerA);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      expect(await bal(makerA)).to.equal(a0);
      expect((await otc.getOffer(1)).open).to.equal(false);
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(100));
      expect(await bal(otc)).to.equal(u(290));
      expect(await otc.owed(T.target)).to.equal(u(290));
      // the claim can't be paid from other users' escrow either
      await expect(otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // a surplus too small for the charge changes nothing
      await T.connect(third).transfer(otc.target, u(0.5));
      await expect(otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // the holder (or anyone) tops the surplus up to the charge: the claim pays out, and nobody else paid
      await T.connect(makerA).transfer(otc.target, u(0.5));
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100));
      expect(await bal(otc)).to.equal(u(190));
      expect(await otc.owed(T.target)).to.equal(u(190));
      await booksMatch([makerA, makerB, proposer]);
    });

    it("a charge on contract senders only: deposits cost exactly their amount, exits pay out with a surplus", async () => {
      await T.setTop(100, true, 0);
      const a0 = await bal(makerA);
      await sellT(makerA);
      expect(a0 - (await bal(makerA))).to.equal(u(100));
      await T.connect(third).transfer(otc.target, u(5));
      await otc.connect(makerA).cancel(1);
      expect(await bal(makerA)).to.equal(a0);
      expect(await surplus()).to.equal(u(4));
    });

    it("a charge on senders above a balance: the transfer that lifts the OTC over it is the surplus that pays", async () => {
      await sellT(makerA);
      await T.setTop(100, false, u(150)); // 1% on top for a sender that holds more than 150
      await otc.connect(makerA).cancel(1); // under the threshold: plain
      await sellT(makerA);
      await T.connect(third).transfer(otc.target, u(51)); // the OTC now holds 151
      const a0 = await bal(makerA);
      await expect(otc.connect(makerA).cancel(2)).to.not.emit(otc, "Parked");
      expect((await bal(makerA)) - a0).to.equal(u(100));
      expect(await surplus()).to.equal(u(50));
    });

    it("a token that charges the payer on top is refused at the deposit, before any escrow is taken", async () => {
      const tax = await (await ethers.getContractFactory("SendTaxToken")).deploy();
      await otc.setAllowedTokens([tax.target], true);
      await tax.mint(makerA.address, ethers.parseEther("1000"));
      await tax.connect(makerA).approve(otc.target, ethers.MaxUint256);
      await tax.setTax(100);
      await expect(otc.connect(makerA).createOffer(tax.target, ethers.parseEther("100"), usdc.target, u(1), ethers.ZeroAddress, exp, true)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // as the buy side of a fill, too
      await tax.setTax(0);
      await otc.connect(makerB).createOffer(usdc.target, u(100), tax.target, ethers.parseEther("100"), ethers.ZeroAddress, exp, true);
      await tax.setTax(100);
      await expect(otc.connect(makerA).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      await tax.setTax(0);
      await otc.connect(makerA).fill(1, u(100));
    });
  });

  describe("ZC-M-29: a token rule for one recipient can't hold an offer or a counter open", () => {
    it("the token reports a send to the maker as done and moves nothing: the offer closes and the refund is parked", async () => {
      await threeEscrows();
      await T.setSilentTo(makerA.address, true);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      expect((await otc.getOffer(1)).open).to.equal(false);
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(100));
      expect(await otc.owed(T.target)).to.equal(u(290));
      expect(await bal(otc)).to.equal(u(290));
      // to itself the claim still can't be paid (a send that moves nothing is never booked as paid)
      await expect(otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // to a second address it is paid in full
      await otc.connect(makerA).withdrawClaimable(T.target, second.address, u(100));
      expect(await bal(second)).to.equal(u(1100));
      expect(await otc.owed(T.target)).to.equal(u(190));
      await booksMatch([makerA, makerB, proposer]);
    });

    it("the same for a proposer's counter, also after expiry and while the OTC is paused", async () => {
      await threeEscrows();
      await T.setSilentTo(proposer.address, true);
      await otc.pause();
      await time.increase(30 * 86400);
      await expect(otc.connect(proposer).withdrawCounter(1)).to.emit(otc, "Parked").withArgs(proposer.address, T.target, u(90));
      expect((await otc.getCounter(1)).open).to.equal(false);
      await otc.connect(proposer).withdrawClaimable(T.target, second.address, u(90));
      expect(await bal(second)).to.equal(u(1090));
    });

    it("a 1% charge on top for the maker and the proposer only: both refunds are parked whole and withdrawn elsewhere", async () => {
      await threeEscrows();
      await T.setTopTo(makerA.address, 100);
      await T.setTopTo(proposer.address, 100);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      await expect(otc.connect(proposer).withdrawCounter(1)).to.emit(otc, "Parked").withArgs(proposer.address, T.target, u(90));
      expect(await bal(otc)).to.equal(u(290)); // the refused sends were undone: nothing left, no charge was taken
      expect(await bal(owner)).to.equal(0); // the issuer got no charge
      await otc.connect(makerA).withdrawClaimable(T.target, second.address, u(100));
      await otc.connect(proposer).withdrawClaimable(T.target, second.address, u(90));
      expect(await bal(second)).to.equal(u(1190));
      // maker B is whole
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerB)).to.equal(u(1000));
      expect(await bal(otc)).to.equal(0);
      expect(await otc.owed(T.target)).to.equal(0);
    });

    it("control: a token that reverts on the recipient parks as before, and a third party's fill is not affected", async () => {
      await threeEscrows();
      await T.setRevertTo(makerA.address, true);
      await otc.connect(second).fill(1, u(40)); // the send to the taker is plain
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(60));
      await otc.connect(makerA).withdrawClaimable(T.target, second.address, u(60));
      expect(await bal(second)).to.equal(u(1100));
    });

    it("a token that burns all the gas of a transfer: the cancel still closes the offer and parks", async () => {
      await threeEscrows();
      await T.setBurnGas(true);
      await expect(otc.connect(makerA).cancel(1, { gasLimit: 3_000_000 })).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      expect((await otc.getOffer(1)).open).to.equal(false);
      await T.setBurnGas(false);
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100));
      expect(await bal(makerA)).to.equal(u(1000));
    });

    it("a token whose balance can't be read any more: the cancel closes the offer and parks (it reverted before)", async () => {
      const brick = await (await ethers.getContractFactory("BrickToken")).deploy();
      await otc.setAllowedTokens([brick.target], true);
      await brick.mint(makerA.address, 100);
      await brick.connect(makerA).approve(otc.target, 100);
      await otc.connect(makerA).createOffer(brick.target, 100, usdc.target, 1, ethers.ZeroAddress, exp, true);
      await brick.setBricked(true);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, brick.target, 100);
      await brick.setBricked(false);
      await otc.connect(makerA).withdrawClaimable(brick.target, makerA.address, 100);
      expect(await brick.balanceOf(makerA.address)).to.equal(100);
      expect(await otc.owed(brick.target)).to.equal(0);
    });
  });

  describe("ZC-M-31: a token that moves the funds and answers false is refunded once", () => {
    it("a cancel during the misreport delivers the refund and parks nothing; the others keep their escrow", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.setLie(true);
      const a0 = await bal(makerA);
      await expect(otc.connect(makerA).cancel(1)).to.not.emit(otc, "Parked");
      expect((await bal(makerA)) - a0).to.equal(u(100));
      expect(await otc.claimable(makerA.address, T.target)).to.equal(0);
      expect(await bal(otc)).to.equal(u(100));
      expect(await otc.owed(T.target)).to.equal(u(100));
      await T.setLie(false);
      await expect(otc.connect(makerA).withdrawClaimable(T.target, second.address, u(100))).to.be.revertedWithCustomError(otc, "TooMuch");
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerB)).to.equal(u(1000));
      expect(await bal(makerA)).to.equal(u(1000)); // not 1100
      expect(await bal(otc)).to.equal(0);
    });

    it("the same for a proposer's counter, and for a user who sized its escrow to everyone else's", async () => {
      await threeEscrows();
      await otc.connect(second).createOffer(T.target, u(290), usdc.target, u(1), ethers.ZeroAddress, exp, true); // offer 4
      await T.setLie(true);
      await expect(otc.connect(proposer).withdrawCounter(1)).to.not.emit(otc, "Parked");
      await expect(otc.connect(second).cancel(4)).to.not.emit(otc, "Parked");
      await T.setLie(false);
      expect(await bal(proposer)).to.equal(u(1000));
      expect(await bal(second)).to.equal(u(1000)); // not 1290
      expect(await otc.claimable(second.address, T.target)).to.equal(0);
      await otc.connect(makerA).cancel(1);
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerA)).to.equal(u(1000));
      expect(await bal(makerB)).to.equal(u(1000));
      expect(await otc.owed(T.target)).to.equal(0);
    });

    it("a misreport for one recipient only: still paid once", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.setLieTo(makerA.address, true);
      await otc.connect(makerA).cancel(1);
      expect(await otc.claimable(makerA.address, T.target)).to.equal(0);
      expect(await bal(makerA)).to.equal(u(1000));
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerB)).to.equal(u(1000));
    });

    it("a token that moves only part of a refund: that part is booked as sent and only the rest is parked", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.setPartTo(makerA.address, 4000); // moves 40% and answers true
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(60));
      expect(await bal(makerA)).to.equal(u(940));
      expect(await bal(otc)).to.equal(u(160));
      expect(await otc.owed(T.target)).to.equal(u(160));
      await otc.connect(makerA).withdrawClaimable(T.target, second.address, u(60));
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerB)).to.equal(u(1000));
      expect(await bal(otc)).to.equal(0);
    });

    it("a recipient that sends part of the refund back while it receives it: only what stayed out is booked", async () => {
      const B = await (await ethers.getContractFactory("BounceToken")).deploy();
      await otc.setAllowedTokens([B.target], true);
      for (const s of [makerA, makerB]) { await B.mint(s.address, 1000); await B.connect(s).approve(otc.target, 1000); }
      await otc.connect(makerA).createOffer(B.target, 100, usdc.target, 1, ethers.ZeroAddress, exp, true);
      await otc.connect(makerB).createOffer(B.target, 100, usdc.target, 1, ethers.ZeroAddress, exp, true);
      await B.setBounce(otc.target, 2500);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, B.target, 25);
      expect(await B.balanceOf(otc.target)).to.equal(125);
      expect(await otc.owed(B.target)).to.equal(125);
      await B.setBounce(otc.target, 0);
      await otc.connect(makerA).withdrawClaimable(B.target, makerA.address, 25);
      await otc.connect(makerB).cancel(2);
      expect(await B.balanceOf(makerA.address)).to.equal(1000);
      expect(await B.balanceOf(makerB.address)).to.equal(1000);
    });
  });

  describe("a settlement or a claim never books a send that moved only part (found in the review of the plan)", () => {
    it("a token moves half of a fill to the taker: the fill is refused as a whole, and nobody pays for half", async () => {
      await sellT(makerA); // offer 1: 100 T for 100 USDC
      await T.setPartTo(third.address, 5000); // moves 50% and answers true
      const paid = await usdc.balanceOf(third.address);
      await expect(otc.connect(third).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      expect(await usdc.balanceOf(third.address)).to.equal(paid);
      expect((await otc.getOffer(1)).sellRemaining).to.equal(u(100));
      expect(await bal(otc)).to.equal(u(100));
      expect(await surplus()).to.equal(0);
      // a taker the rule does not name fills as before, and the maker can still leave
      await otc.connect(second).fill(1, u(40));
      expect(await bal(second)).to.equal(u(1040));
      await expect(otc.connect(makerA).cancel(1)).to.not.emit(otc, "Parked");
      expect(await bal(otc)).to.equal(0);
      expect(await otc.owed(T.target)).to.equal(0);
    });

    it("the same when the short send is the maker's proceeds, or the fee", async () => {
      await buyT(third); // offer 1: 100 USDC for 100 T, so a fill pays T on to the maker and the fee recipient
      for (const short of [third, feeTo]) {
        await T.setPartTo(short.address, 5000);
        await expect(otc.connect(makerA).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
        await T.setPartTo(short.address, 0);
      }
      expect(await bal(makerA)).to.equal(u(1000));
      expect(await bal(otc)).to.equal(0);
      await otc.connect(makerA).fill(1, u(100));
      expect(await bal(third)).to.equal(u(1099.75));
      expect(await bal(feeTo)).to.equal(u(0.25));
      expect(await bal(otc)).to.equal(0);
      expect(await otc.owed(T.target)).to.equal(0);
    });

    it("an accepted counter is refused as a whole too, and the proposer takes the escrow back", async () => {
      await sellT(makerA); // offer 1: 100 T for 100 USDC
      await otc.connect(proposer).proposeCounter(1, u(100), u(90), exp); // 90 USDC escrowed for the 100 T
      await T.setPartTo(proposer.address, 5000);
      const makerUsdc = await usdc.balanceOf(makerA.address);
      await expect(otc.connect(makerA).acceptCounter(1)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      expect(await usdc.balanceOf(makerA.address)).to.equal(makerUsdc);
      expect((await otc.getCounter(1)).open).to.equal(true);
      expect((await otc.getOffer(1)).sellRemaining).to.equal(u(100));
      const back = await usdc.balanceOf(proposer.address);
      await otc.connect(proposer).withdrawCounter(1);
      expect((await usdc.balanceOf(proposer.address)) - back).to.equal(u(90));
      expect(await otc.owed(usdc.target)).to.equal(0);
    });

    it("a parked claim through a token that moves 40%: the 40 are paid and booked, and the other 60 stay a claim", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.setSilentTo(makerA.address, true);
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      await T.setSilentTo(makerA.address, false);
      await T.setPartTo(makerA.address, 4000); // moves 40% and answers true
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100));
      expect(await bal(makerA)).to.equal(u(940));
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(60)); // it was zeroed before: 60 lost
      expect(await otc.owed(T.target)).to.equal(u(160));
      expect(await bal(otc)).to.equal(u(160));
      // again: 40% of the 60. Nothing is ever written off
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(60));
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(36));
      // the rest goes to an address the rule does not name, in full
      await otc.connect(makerA).withdrawClaimable(T.target, second.address, u(36));
      expect(await bal(second)).to.equal(u(1036));
      expect(await otc.claimable(makerA.address, T.target)).to.equal(0);
      // the other maker's escrow was never touched
      await otc.connect(makerB).cancel(2);
      expect(await bal(makerB)).to.equal(u(1000));
      expect(await bal(otc)).to.equal(0);
      expect(await otc.owed(T.target)).to.equal(0);
      await booksMatch([makerA, makerB]);
    });

    it("a claim that the token moves nothing of is refused and stays whole", async () => {
      await sellT(makerA);
      await T.setSilentTo(makerA.address, true);
      await otc.connect(makerA).cancel(1);
      await expect(otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(100));
      expect(await otc.owed(T.target)).to.equal(u(100));
    });
  });

  // The Pool lets such a send through since Zero Cool's round 2 (M-07) and Credit since pre-audit M-M: refusing it
  // locked collateral, escrow and claims. In the OTC a settlement is all or nothing, so it is refused there, and
  // every escrow and claim still leaves.
  describe("a token that takes less from its sender than it sends (a credit to the sender, or rounding)", () => {
    it("a parked claim is paid in full and never locked; only the token's own credit stays behind", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.setSilentTo(makerA.address, true);
      await otc.connect(makerA).cancel(1); // 100 parked for maker A
      await T.setSilentTo(makerA.address, false);
      await T.setGift(100); // from now on every transfer credits its sender 1% of the amount
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100));
      expect(await bal(makerA)).to.equal(u(1000)); // paid in full
      expect(await otc.claimable(makerA.address, T.target)).to.equal(u(1)); // the token's credit, owed to the claimer
      expect(await bal(otc)).to.equal(u(101));
      expect(await otc.owed(T.target)).to.equal(u(101));
      expect(await surplus()).to.equal(0);
      await booksMatch([makerA, makerB]);
    });

    it("every escrow leaves in full by cancel and withdrawCounter, and settlements wait until the token is plain again", async () => {
      await threeEscrows();
      await T.setGift(100);
      // settlements in the token are refused as a whole
      await expect(otc.connect(third).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      await expect(otc.connect(third).acceptCounter(1)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // every escrow leaves in full; what the token credited to the OTC is parked for the one who left
      for (const [who, call, back] of [[makerA, () => otc.connect(makerA).cancel(1), u(100)], [makerB, () => otc.connect(makerB).cancel(2), u(100)], [proposer, () => otc.connect(proposer).withdrawCounter(1), u(90)]]) {
        const b = await bal(who);
        await expect(call()).to.emit(otc, "Parked").withArgs(who.address, T.target, back / 100n);
        expect((await bal(who)) - b).to.equal(back);
      }
      expect(await surplus()).to.equal(0);
      await booksMatch([makerA, makerB, proposer]);
      // plain again: trading resumes
      await T.setGift(0);
      await sellT(makerA);
      await otc.connect(third).fill(4, u(100));
      expect(await surplus()).to.equal(0);
    });
  });

  describe("the refund call itself", () => {
    it("only the OTC can call refundOut", async () => {
      await sellT(makerA);
      await expect(otc.connect(makerA).refundOut(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "NotSelf");
      await expect(otc.connect(owner).refundOut(T.target, owner.address, u(100))).to.be.revertedWithCustomError(otc, "NotSelf");
    });

    it("a token that calls back into the OTC during a refund gets nowhere: cancel, withdrawClaimable and refundOut", async () => {
      for (const mode of [1, 2, 3]) {
        await sellT(makerA);
        const id = Number(await otc.offerCount());
        await sellT(makerB);
        await T.setHook(otc.target, mode);
        const a0 = await bal(makerA);
        await expect(otc.connect(makerA).cancel(id)).to.not.emit(otc, "Parked");
        expect(await T.hookHit()).to.equal(true);
        // the inner call reverted: with the reentrancy guard's error (1, 2), or NotSelf (3)
        expect(await T.hookResult()).to.equal(otc.interface.getError(mode === 3 ? "NotSelf" : "ReentrancyGuardReentrantCall").selector);
        expect((await bal(makerA)) - a0).to.equal(u(100));
        await T.setHook(ethers.ZeroAddress, 0);
        await otc.connect(makerB).cancel(id + 1);
        expect(await otc.owed(T.target)).to.equal(0);
        expect(await bal(otc)).to.equal(0);
      }
    });

    it("a short balance parks the whole refund, and a short OTC never takes new escrow (as before)", async () => {
      await sellT(makerA);
      await sellT(makerB);
      await T.claw(otc.target, u(150)); // the OTC holds 50 against 200
      await expect(otc.connect(makerA).cancel(1)).to.emit(otc, "Parked").withArgs(makerA.address, T.target, u(100));
      await expect(otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(100))).to.be.revertedWithCustomError(otc, "Short");
      await otc.connect(makerA).withdrawClaimable(T.target, makerA.address, u(50)); // what is there goes to the first out
      await expect(sellT(third)).to.be.revertedWithCustomError(otc, "Short");
    });
  });

  it("random activity while the token's rules change: the books match, and a send never makes the OTC short", async function () {
    this.timeout(600_000);
    const users = [makerA, makerB, proposer, second];
    const PARKED = otc.interface.getEvent("Parked").topicHash;
    for (const seed0 of [3, 11, 29, 71, 113]) {
      // a fresh OTC and token per seed
      T = await (await ethers.getContractFactory("RuleToken")).deploy(6);
      otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
      await otc.setAllowedTokens([T.target, usdc.target], true);
      await otc.setFee(25, feeTo.address);
      for (const s of [...users, third]) { await T.mint(s.address, u(100000)); await T.connect(s).approve(otc.target, ethers.MaxUint256); await usdc.connect(s).approve(otc.target, ethers.MaxUint256); }
      let seed = seed0;
      // mulberry32: the low bits of a plain LCG repeat too fast to mix the rule switches
      const rnd = (n) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
      let done = 0, parked = 0, refused = 0, donated = 0n;
      for (let i = 0; i < 300; i++) {
        const a = users[rnd(users.length)];
        const k = rnd(15);
        const n = Number(await otc.offerCount());
        const c = Number(await otc.counterCount());
        const s0 = await surplus();
        let userTx = false;
        try {
          if (k === 0 || n === 0) { userTx = true; await (rnd(2) ? sellT(a, 1 + rnd(50)) : buyT(a, 1 + rnd(50))); }
          else if (k === 1) { userTx = true; await otc.connect(a).fill(1 + rnd(n), u(1 + rnd(30))); }
          else if (k === 2) { userTx = true; const id = 1 + rnd(n); const o = await otc.getOffer(id); const r = await (await otc.connect(users.find((x) => x.address === o.maker)).cancel(id)).wait(); if (r.logs.some((l) => l.topics[0] === PARKED)) parked++; }
          else if (k === 3) { userTx = true; await otc.connect(a).proposeCounter(1 + rnd(n), u(1 + rnd(10)), u(1 + rnd(30)), exp); }
          else if (k === 4 && c) { userTx = true; const id = 1 + rnd(c); const cc = await otc.getCounter(id); const r = await (await otc.connect(users.find((x) => x.address === cc.proposer)).withdrawCounter(id)).wait(); if (r.logs.some((l) => l.topics[0] === PARKED)) parked++; }
          else if (k === 5 && c) { userTx = true; const id = 1 + rnd(c); const cc = await otc.getCounter(id); const o = await otc.getOffer(cc.offerId); await otc.connect(users.find((x) => x.address === o.maker)).acceptCounter(id); }
          else if (k === 6) { userTx = true; const cl = await otc.claimable(a.address, T.target); if (cl > 0n) await otc.connect(a).withdrawClaimable(T.target, users[rnd(users.length)].address, 1n + BigInt(rnd(Number(cl)))); }
          // the issuer changes the rules
          else if (k === 7) await T.setSilentTo(a.address, rnd(2) === 0);
          else if (k === 8) await T.setTopTo(a.address, rnd(2) ? 100 : 0);
          else if (k === 9) await T.setLieTo(a.address, rnd(2) === 0);
          else if (k === 10) await T.setPartTo(a.address, rnd(2) ? 5000 : 0);
          else if (k === 11) await (rnd(3) ? T.setTop(rnd(2) ? 100 : 0, rnd(2) === 0, 0) : T.setLie(rnd(2) === 0));
          else if (k === 12) await T.setRevertTo(a.address, rnd(2) === 0);
          else if (k === 14) await T.setGift(rnd(2) ? 100 : 0); // every transfer credits its sender 1%: the OTC is debited less
          else if (k === 13) { const gift = u(rnd(3)); await T.connect(third).transfer(otc.target, gift); donated += gift; } // a surplus from outside (it pays any charge on top itself)
          if (userTx) done++;
        } catch (e) {
          refused++;
          if (!/SafeERC20FailedOperation|UnsupportedToken|Short|NotOpen|Expired|NotMaker|NotProposer|TooMuch|ZeroAmount|PartialNotAllowed|NotAllowedTaker|blocked/.test(String(e.message))) throw e;
        }
        const s1 = await surplus();
        // a user's call never leaves the OTC short, and while it is not short the surplus only pays charges on top
        if (userTx) expect(s1 >= 0n, `seed ${seed0} step ${i}: surplus ${s0} -> ${s1}`).to.equal(true);
        // and never adds to the surplus: a send that is booked has left in full, so nothing stays behind with no owner
        if (userTx) expect(s1 <= s0, `seed ${seed0} step ${i}: surplus grew ${s0} -> ${s1}`).to.equal(true);
        await booksMatch(users);
      }
      expect(done).to.be.greaterThan(30);
      if (process.env.FUZZ_LOG) console.log(`      seed ${seed0}: ${done} user calls went through, ${parked} refunds parked, ${refused} calls refused`);
      // the rules end: everyone leaves, and every escrow and claim is paid in full
      await T.setTop(0, false, 0);
      await T.setLie(false);
      await T.setGift(0);
      for (const x of users) { await T.setSilentTo(x.address, false); await T.setTopTo(x.address, 0); await T.setLieTo(x.address, false); await T.setPartTo(x.address, 0); await T.setRevertTo(x.address, false); }
      for (let i = 1; i <= Number(await otc.offerCount()); i++) { const o = await otc.getOffer(i); if (o.open) await otc.connect(users.find((x) => x.address === o.maker)).cancel(i); }
      for (let i = 1; i <= Number(await otc.counterCount()); i++) { const cc = await otc.getCounter(i); if (cc.open) await otc.connect(users.find((x) => x.address === cc.proposer)).withdrawCounter(i); }
      for (const x of users) { const cl = await otc.claimable(x.address, T.target); if (cl > 0n) await otc.connect(x).withdrawClaimable(T.target, x.address, cl); }
      expect(await otc.owed(T.target)).to.equal(0);
      expect(await otc.owed(usdc.target)).to.equal(0);
      expect(await surplus()).to.be.gte(0n);
      // what is left in the OTC at the end came from outside: no user's tokens stayed behind
      expect(await surplus()).to.be.lte(donated);
    }
  });
});
