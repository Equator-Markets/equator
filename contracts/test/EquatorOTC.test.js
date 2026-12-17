const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);

describe("EquatorOTC", () => {
  let otc, hype, usdc, owner, maker, taker, other, exp;

  beforeEach(async () => {
    [owner, maker, taker, other] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([hype.target, usdc.target], true);
    for (const s of [maker, taker, other]) {
      await hype.mint(s.address, u(1000));
      await usdc.mint(s.address, u(100000, 6));
      await hype.connect(s).approve(otc.target, ethers.MaxUint256);
      await usdc.connect(s).approve(otc.target, ethers.MaxUint256);
    }
    exp = (await time.latest()) + 3600;
  });

  // maker sells 100 HYPE for 5,500 USDC (55 USDC each)
  const post = (opts = {}) =>
    otc
      .connect(maker)
      .createOffer(hype.target, u(100), usdc.target, u(5500, 6), opts.taker ?? ethers.ZeroAddress, opts.exp ?? exp, opts.partial ?? true);

  it("escrows the sell side on create", async () => {
    await expect(post()).to.emit(otc, "OfferCreated");
    expect(await hype.balanceOf(otc.target)).to.equal(u(100));
    const o = await otc.getOffer(1);
    expect(o.open).to.equal(true);
    expect(o.sellRemaining).to.equal(u(100));
  });

  it("rejects bad inputs", async () => {
    await expect(otc.connect(maker).createOffer(hype.target, 0, usdc.target, 1, ethers.ZeroAddress, exp, true)).to.be.revertedWithCustomError(otc, "ZeroAmount");
    await expect(otc.connect(maker).createOffer(hype.target, 1, hype.target, 1, ethers.ZeroAddress, exp, true)).to.be.revertedWithCustomError(otc, "SameToken");
    await expect(post({ exp: (await time.latest()) - 1 })).to.be.revertedWithCustomError(otc, "BadExpiry");
  });

  it("swaps both sides atomically on a full fill", async () => {
    await post();
    const mU = await usdc.balanceOf(maker.address);
    const tH = await hype.balanceOf(taker.address);
    await expect(otc.connect(taker).fill(1, u(100))).to.emit(otc, "OfferFilled").withArgs(1, taker.address, u(100), u(5500, 6), 0);
    expect(await usdc.balanceOf(maker.address)).to.equal(mU + u(5500, 6));
    expect(await hype.balanceOf(taker.address)).to.equal(tH + u(100));
    expect(await hype.balanceOf(otc.target)).to.equal(0);
    expect((await otc.getOffer(1)).open).to.equal(false);
    await expect(otc.connect(other).fill(1, 1)).to.be.revertedWithCustomError(otc, "NotOpen");
  });

  it("fills partially pro rata, rounding up for the maker", async () => {
    await post();
    await otc.connect(taker).fill(1, u(40));
    expect((await otc.getOffer(1)).sellRemaining).to.equal(u(60));
    // 1 wei of HYPE costs ceil(1 * 5500e6 / 100e18) = 1 unit of USDC, never 0
    expect(await otc.quote(1, 1)).to.equal(1);
    await otc.connect(other).fill(1, u(60));
    expect((await otc.getOffer(1)).open).to.equal(false);
  });

  it("enforces all-or-nothing offers", async () => {
    await post({ partial: false });
    await expect(otc.connect(taker).fill(1, u(50))).to.be.revertedWithCustomError(otc, "PartialNotAllowed");
    await otc.connect(taker).fill(1, u(100));
  });

  it("limits private offers to the named taker", async () => {
    await post({ taker: taker.address });
    await expect(otc.connect(other).fill(1, u(10))).to.be.revertedWithCustomError(otc, "NotAllowedTaker");
    await otc.connect(taker).fill(1, u(10));
  });

  it("blocks fills after expiry but still lets the maker cancel", async () => {
    await post();
    await time.increaseTo(exp);
    await expect(otc.connect(taker).fill(1, u(10))).to.be.revertedWithCustomError(otc, "Expired");
    const before = await hype.balanceOf(maker.address);
    await otc.connect(maker).cancel(1);
    expect(await hype.balanceOf(maker.address)).to.equal(before + u(100));
  });

  it("refunds only the unfilled part on cancel, maker only", async () => {
    await post();
    await otc.connect(taker).fill(1, u(30));
    await expect(otc.connect(taker).cancel(1)).to.be.revertedWithCustomError(otc, "NotMaker");
    await expect(otc.connect(maker).cancel(1)).to.emit(otc, "OfferCancelled").withArgs(1, u(70));
    expect(await hype.balanceOf(otc.target)).to.equal(0);
    await expect(otc.connect(maker).cancel(1)).to.be.revertedWithCustomError(otc, "NotOpen");
  });

  describe("counter-offers", () => {
    it("escrows the counter and settles both escrows on accept", async () => {
      await post();
      // taker offers 5,300 USDC for all 100 HYPE
      await expect(otc.connect(taker).proposeCounter(1, u(100), u(5300, 6), exp)).to.emit(otc, "CounterProposed");
      expect(await usdc.balanceOf(otc.target)).to.equal(u(5300, 6));
      await expect(otc.connect(taker).acceptCounter(1)).to.be.revertedWithCustomError(otc, "NotMaker");
      const mU = await usdc.balanceOf(maker.address);
      const tH = await hype.balanceOf(taker.address);
      await otc.connect(maker).acceptCounter(1);
      expect(await usdc.balanceOf(maker.address)).to.equal(mU + u(5300, 6));
      expect(await hype.balanceOf(taker.address)).to.equal(tH + u(100));
      expect(await hype.balanceOf(otc.target)).to.equal(0);
      expect(await usdc.balanceOf(otc.target)).to.equal(0);
      expect((await otc.getOffer(1)).open).to.equal(false);
    });

    it("lets the proposer withdraw, and refunds even after the offer closes", async () => {
      await post();
      await otc.connect(taker).proposeCounter(1, u(50), u(2600, 6), exp);
      await otc.connect(other).fill(1, u(100)); // offer gone
      await expect(otc.connect(maker).acceptCounter(1)).to.be.revertedWithCustomError(otc, "NotOpen");
      await expect(otc.connect(other).withdrawCounter(1)).to.be.revertedWithCustomError(otc, "NotProposer");
      const before = await usdc.balanceOf(taker.address);
      await otc.connect(taker).withdrawCounter(1);
      expect(await usdc.balanceOf(taker.address)).to.equal(before + u(2600, 6));
      await expect(otc.connect(taker).withdrawCounter(1)).to.be.revertedWithCustomError(otc, "NotOpen");
    });

    it("rejects a counter bigger than what is left, or after it expires", async () => {
      await post();
      await otc.connect(other).fill(1, u(80));
      await expect(otc.connect(taker).proposeCounter(1, u(30), u(1, 6), exp)).to.be.revertedWithCustomError(otc, "TooMuch");
      await otc.connect(taker).proposeCounter(1, u(20), u(1000, 6), exp - 1800);
      await time.increaseTo(exp - 1800);
      await expect(otc.connect(maker).acceptCounter(1)).to.be.revertedWithCustomError(otc, "Expired");
    });
  });

  describe("fees and admin", () => {
    it("caps the fee and takes it from the maker's proceeds", async () => {
      await expect(otc.setFee(51, owner.address)).to.be.revertedWithCustomError(otc, "FeeTooHigh");
      await expect(otc.connect(maker).setFee(10, maker.address)).to.be.revertedWithCustomError(otc, "OwnableUnauthorizedAccount");
      await otc.setFee(30, other.address); // 0.30%
      await post();
      const oU = await usdc.balanceOf(other.address);
      const mU = await usdc.balanceOf(maker.address);
      await otc.connect(taker).fill(1, u(100));
      expect(await usdc.balanceOf(other.address)).to.equal(oU + u(16.5, 6));
      expect(await usdc.balanceOf(maker.address)).to.equal(mU + u(5483.5, 6));
    });

    it("pause blocks new risk but never blocks refunds", async () => {
      await post();
      await otc.connect(taker).proposeCounter(1, u(10), u(500, 6), exp);
      await otc.pause();
      await expect(post()).to.be.revertedWithCustomError(otc, "EnforcedPause");
      await expect(otc.connect(taker).fill(1, u(1))).to.be.revertedWithCustomError(otc, "EnforcedPause");
      await otc.connect(taker).withdrawCounter(1);
      await otc.connect(maker).cancel(1);
      expect(await hype.balanceOf(otc.target)).to.equal(0);
      expect(await usdc.balanceOf(otc.target)).to.equal(0);
    });
  });

  it("rejects fee-on-transfer tokens", async () => {
    const fee = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
    await fee.mint(maker.address, u(100));
    await fee.connect(maker).approve(otc.target, ethers.MaxUint256);
    // not on the owner's list: refused before any escrow (audit 3 M-04, M-06, M-07)
    await expect(otc.connect(maker).createOffer(fee.target, u(100), usdc.target, u(1, 6), ethers.ZeroAddress, exp, true)).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    // listed by mistake: the exact-pull check still refuses it
    await otc.setAllowedTokens([fee.target], true);
    await expect(otc.connect(maker).createOffer(fee.target, u(100), usdc.target, u(1, 6), ethers.ZeroAddress, exp, true)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
  });

  it("audit 3 allowlist: settlements need both tokens listed; exits work for a delisted token", async () => {
    await post();
    await otc.connect(taker).proposeCounter(1, u(50), u(2600, 6), exp);
    await otc.setAllowedTokens([usdc.target], false);
    await expect(otc.connect(taker).fill(1, u(10))).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    await expect(otc.connect(maker).acceptCounter(1)).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    await expect(otc.connect(taker).proposeCounter(1, u(10), u(600, 6), exp)).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    await expect(post()).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    await otc.connect(taker).withdrawCounter(1);
    await otc.connect(maker).cancel(1);
    expect(await hype.balanceOf(otc.target)).to.equal(0);
    expect(await usdc.balanceOf(otc.target)).to.equal(0);
    await expect(otc.connect(other).setAllowedTokens([usdc.target], true)).to.be.revertedWithCustomError(otc, "OwnableUnauthorizedAccount");
  });

  it("keeps escrow equal to open offers plus open counters across random activity", async () => {
    let seed = 7;
    const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const users = [maker, taker, other];
    for (let i = 0; i < 60; i++) {
      const a = users[rnd(3)];
      const k = rnd(5);
      const n = Number(await otc.offerCount());
      try {
        if (k === 0 || n === 0) await otc.connect(a).createOffer(hype.target, u(1 + rnd(50)), usdc.target, u(10 + rnd(3000), 6), ethers.ZeroAddress, exp, true);
        else if (k === 1) await otc.connect(a).fill(1 + rnd(n), u(1 + rnd(20)));
        else if (k === 2) await otc.connect(a).cancel(1 + rnd(n));
        else if (k === 3) await otc.connect(a).proposeCounter(1 + rnd(n), u(1 + rnd(10)), u(1 + rnd(500), 6), exp);
        else { const c = Number(await otc.counterCount()); if (c) await otc.connect(a).withdrawCounter(1 + rnd(c)); }
      } catch (_) { /* expected reverts are part of the walk */ }
    }
    let hypeOwed = 0n, usdcOwed = 0n;
    for (let i = 1; i <= Number(await otc.offerCount()); i++) { const o = await otc.getOffer(i); if (o.open) hypeOwed += o.sellRemaining; }
    for (let i = 1; i <= Number(await otc.counterCount()); i++) { const c = await otc.getCounter(i); if (c.open) usdcOwed += c.buyAmount; }
    expect(await hype.balanceOf(otc.target)).to.equal(hypeOwed);
    expect(await usdc.balanceOf(otc.target)).to.equal(usdcOwed);
  });
});
