const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const DAY = 86400;
const BPS = 10000n;
const BONUS_ALL = 65535;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const id32 = (s) => ethers.encodeBytes32String(s);

const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals

describe("EquatorCredit", () => {
  let credit, pm, hype, usdc, kntq, hfeed, kfeed, ufeed, owner, lender, borrower, other, keeper, feeTo;

  const terms = (o = {}) => ({
    loanToken: o.loanToken ?? usdc.target,
    collToken: o.collToken ?? hype.target,
    principal: o.principal ?? u(5000, 6),
    collateral: o.collateral ?? u(200),
    aprBps: o.aprBps ?? 12000, // 120% APR = 10% a month
    duration: o.duration ?? 30 * DAY,
    thresholdBps: o.thresholdBps ?? 0,
    bonusBps: o.bonusBps ?? 0,
  });

  const exp = async (s = 3600) => (await time.latest()) + s;

  const signPrice = async (token, usd, ts) => {
    ts = ts ?? (await time.latest());
    const price = u(usd);
    const inner = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["string", "uint256", "address", "address", "uint256", "uint64"],
        ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts]
      )
    );
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };

  /** Send `credit.<fn>(...args)`. (Kept from the RedStone pull days: the price points are no longer sent.) */
  const withRedstone = async (signer, fn, args) => credit.connect(signer)[fn](...args);

  /** Take offer `id` with keeper + RedStone prices for HYPE/USDC (threshold loans are priced at opening). */
  const takePriced = async (id, principal, hypeUsd = 50, from) => {
    const kc = await signPrice(hype.target, hypeUsd);
    const kl = await signPrice(usdc.target, 1);
    return withRedstone(from ?? lender, "take", [id, principal, kc, kl], [["HYPE", hypeUsd], ["USDC", 1]]);
  };

  beforeEach(async () => {
    [owner, lender, borrower, other, keeper, feeTo] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    kntq = await T.deploy("Kinetiq", "KNTQ", 18);
    const F = await ethers.getContractFactory("MockFeed");
    hfeed = await F.deploy(8, f8(50));
    kfeed = await F.deploy(8, f8(2));
    ufeed = await F.deploy(8, f8(1));

    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);

    // HYPE and KNTQ: keeper price K and RedStone answer F (over the USDC answer). USDC: pegged, with its feed.
    const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 100, feed: ethers.ZeroAddress, feedMaxAge: 22_200, ...o });
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target }));
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(kntq.target, cfg({ feed: kfeed.target }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    await credit.setFee(25, feeTo.address); // 0.25%
    await credit.setInterestFee(0); // most tests check lender amounts gross; the 10% fee has its own test
    await credit.setAllowedTokens([hype.target, usdc.target, kntq.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setThresholdToken(kntq.target, 8000);
    await credit.setCaps(usdc.target, u(10000, 6), u(50000, 6));

    for (const s of [lender, borrower, other]) {
      for (const t of [hype, kntq]) {
        await t.mint(s.address, u(100000));
        await t.connect(s).approve(credit.target, ethers.MaxUint256);
      }
      await usdc.mint(s.address, u(1000000, 6));
      await usdc.connect(s).approve(credit.target, ethers.MaxUint256);
    }
  });

  // ---------------------------------------------------------------- standard loans

  describe("standard loans", () => {
    it("lend offer: partial take, fee, early repay still pays the full fixed interest", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(10000, 6), collateral: u(400) }), ethers.ZeroAddress, await exp(), true);
      expect(await usdc.balanceOf(credit.target)).to.equal(u(10000, 6));

      const b0 = await usdc.balanceOf(borrower.address);
      await credit.connect(borrower).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      // 5,000 USDC needs 200 HYPE at the offer's ratio; 0.25% fee = 12.5 USDC
      expect(await hype.balanceOf(credit.target)).to.equal(u(200));
      expect((await usdc.balanceOf(borrower.address)) - b0).to.equal(u(4987.5, 6));
      expect(await usdc.balanceOf(feeTo.address)).to.equal(u(12.5, 6));
      expect((await credit.getOffer(1)).remaining).to.equal(u(5000, 6));

      await time.increase(15 * DAY);
      const l0 = await usdc.balanceOf(lender.address);
      const h0 = await hype.balanceOf(borrower.address);
      await expect(credit.connect(borrower).repay(1)).to.emit(credit, "LoanRepaid");
      const got = (await usdc.balanceOf(lender.address)) - l0;
      // repaid on day 15 of 30: still the full 5,000 * 120% * 30/365 ≈ 493.15 USDC
      expect(got).to.be.closeTo(u(5493.15, 6), u(0.05, 6));
      expect((await hype.balanceOf(borrower.address)) - h0).to.equal(u(200));
      expect((await credit.getLoan(1)).status).to.equal(2n);
    });

    it("Equator keeps 10% of the interest on repayment", async () => {
      await credit.setInterestFee(1000);
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      await time.increase(30 * DAY);
      const l0 = await usdc.balanceOf(lender.address);
      const f0 = await usdc.balanceOf(feeTo.address);
      await expect(credit.connect(borrower).repay(1)).to.emit(credit, "InterestFeePaid");
      const fee = (await usdc.balanceOf(feeTo.address)) - f0;
      const toLender = (await usdc.balanceOf(lender.address)) - l0;
      // 5,000 at 120% APR for 30 days ≈ 493.15 interest: 49.32 to Equator, the rest to the lender
      expect(fee).to.be.closeTo(u(49.32, 6), u(0.02, 6));
      expect(toLender).to.be.closeTo(u(5000 + 443.84, 6), u(0.05, 6));
      await expect(credit.setInterestFee(2001)).to.be.revertedWithCustomError(credit, "FeeTooHigh");
    });

    it("interest is the full fixed amount from day one and never grows past it", async () => {
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      expect(await credit.interestDue(1)).to.be.closeTo(u(493.15, 6), u(0.01, 6));
      await time.increase(30 * DAY + 3600);
      // 5,000 * 120% * 30/365
      expect(await credit.interestDue(1)).to.be.closeTo(u(493.15, 6), u(0.01, 6));
    });

    it("borrow offer: default claimed only after due date + grace, collateral to lender", async () => {
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(lender).take(1, u(4000, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "PartialNotAllowed");
      await credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE);

      await time.increase(30 * DAY + 3600);
      await expect(credit.connect(other).claimDefault(1)).to.be.revertedWithCustomError(credit, "NotDue");
      await time.increase(DAY);
      const h0 = await hype.balanceOf(lender.address);
      // ZC-M-03: the first call is the notice; the loan can still be repaid until it has run out
      await expect(credit.connect(other).claimDefault(1)).to.emit(credit, "DefaultNotice");
      await expect(credit.connect(other).claimDefault(1)).to.be.revertedWithCustomError(credit, "NotDue");
      // the notice runs for 72 hours (audit 3 M-03): the attack needs a sequencer outage that long past the grace end
      expect(await credit.DEFAULT_NOTICE()).to.equal(72 * 3600);
      await time.increase(71 * 3600);
      await expect(credit.connect(other).claimDefault(1)).to.be.revertedWithCustomError(credit, "NotDue");
      await time.increase(3600);
      await expect(credit.connect(borrower).repay(1)).to.be.revertedWithCustomError(credit, "PastDue");
      await credit.connect(other).claimDefault(1);
      expect((await hype.balanceOf(lender.address)) - h0).to.equal(u(200));
      expect(await hype.balanceOf(credit.target)).to.equal(0);
      await expect(credit.connect(other).claimDefault(1)).to.be.revertedWithCustomError(credit, "NotActive");
    });

    it("standard loans never read a price, so liquidate is refused", async () => {
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      await expect(credit.liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NoThreshold");
    });

    it("rejects bad terms", async () => {
      const e = await exp();
      await expect(credit.connect(lender).createOffer(true, terms({ principal: 0 }), ethers.ZeroAddress, e, true)).to.be.revertedWithCustomError(credit, "ZeroAmount");
      await expect(credit.connect(lender).createOffer(true, terms({ collToken: usdc.target }), ethers.ZeroAddress, e, true)).to.be.revertedWithCustomError(credit, "SameToken");
      await expect(credit.connect(lender).createOffer(true, terms({ duration: 3600 }), ethers.ZeroAddress, e, true)).to.be.revertedWithCustomError(credit, "BadTerms");
      await expect(credit.connect(lender).createOffer(true, terms({ bonusBps: 500 }), ethers.ZeroAddress, e, true)).to.be.revertedWithCustomError(credit, "BadTerms");
      await expect(credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, e, true)).to.be.revertedWithCustomError(credit, "PartialNotAllowed");
      await expect(credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, (await time.latest()) - 1, true)).to.be.revertedWithCustomError(credit, "BadExpiry");
    });

    it("private offers only fill for the named taker; no self-loans", async () => {
      await credit.connect(lender).createOffer(true, terms(), borrower.address, await exp(), true);
      await expect(credit.connect(other).take(1, u(5000, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NotAllowedTaker");
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), true);
      await expect(credit.connect(lender).take(2, u(5000, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "SelfLoan");
      await credit.connect(borrower).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
    });

    it("cancel refunds unused escrow, even when paused", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(10000, 6), collateral: u(400) }), ethers.ZeroAddress, await exp(), true);
      await credit.connect(borrower).take(1, u(2500, 6), NO_PRICE, NO_PRICE);
      await credit.pause();
      const l0 = await usdc.balanceOf(lender.address);
      await credit.connect(lender).cancelOffer(1);
      expect((await usdc.balanceOf(lender.address)) - l0).to.equal(u(7500, 6));
      await expect(credit.connect(borrower).take(1, 1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "EnforcedPause");
    });

    it("rejects fee-on-transfer tokens", async () => {
      const fot = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy();
      await fot.mint(borrower.address, u(1000));
      await fot.connect(borrower).approve(credit.target, ethers.MaxUint256);
      await credit.setAllowedTokens([fot.target], true);
      await expect(credit.connect(borrower).createOffer(false, terms({ collToken: fot.target }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
    });

    it("a blocklisted lender can't block repayment: funds are parked for them", async () => {
      const busd = await (await ethers.getContractFactory("BlocklistToken")).deploy();
      await credit.setAllowedTokens([busd.target], true);
      for (const s of [lender, borrower]) {
        await busd.mint(s.address, u(100000, 6));
        await busd.connect(s).approve(credit.target, ethers.MaxUint256);
      }
      await credit.connect(borrower).createOffer(false, terms({ loanToken: busd.target }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      await busd.block_(lender.address);
      await expect(credit.connect(borrower).repay(1)).to.emit(credit, "Parked");
      expect((await credit.getLoan(1)).status).to.equal(2n);
      await busd.block_(ethers.ZeroAddress);
      await credit.connect(lender).withdrawClaimable(busd.target);
      expect(await busd.balanceOf(credit.target)).to.equal(0);
    });
  });

  // ---------------------------------------------------------------- presets and counters

  describe("preset matching and counters", () => {
    it("matches a lend and a borrow order on identical preset terms", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(10000, 6), collateral: u(400) }), ethers.ZeroAddress, await exp(), true);
      await credit.connect(borrower).createOffer(false, terms({ principal: u(5000, 6), collateral: u(210) }), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(other).matchOffers(1, 2, NO_PRICE, NO_PRICE)).to.emit(credit, "LoanOpened");
      const L = await credit.getLoan(1);
      expect(L.lender).to.equal(lender.address);
      expect(L.borrower).to.equal(borrower.address);
      expect(L.t.collateral).to.equal(u(210));
      expect((await credit.getOffer(1)).remaining).to.equal(u(5000, 6));
      expect((await credit.getOffer(2)).open).to.equal(false);
    });

    it("refuses to match different terms or too little collateral", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(10000, 6), collateral: u(400) }), ethers.ZeroAddress, await exp(), true);
      await credit.connect(borrower).createOffer(false, terms({ aprBps: 11000 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(other).createOffer(false, terms({ collateral: u(190) }), ethers.ZeroAddress, await exp(), false);
      await expect(credit.matchOffers(1, 2, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "TermsMismatch");
      await expect(credit.matchOffers(1, 3, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "TermsMismatch");
      await expect(credit.matchOffers(2, 1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "TermsMismatch");
    });

    it("lender counters a borrow request; accepting refunds the extra collateral", async () => {
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      // lender offers only 4,000 USDC at 150% APR against 180 of the 200 HYPE
      await credit.connect(lender).proposeCounter(1, terms({ principal: u(4000, 6), collateral: u(180), aprBps: 15000 }), await exp());
      const h0 = await hype.balanceOf(borrower.address);
      await credit.connect(borrower).acceptCounter(1, NO_PRICE, NO_PRICE);
      expect((await hype.balanceOf(borrower.address)) - h0).to.equal(u(20));
      const L = await credit.getLoan(1);
      expect(L.t.principal).to.equal(u(4000, 6));
      expect(L.t.aprBps).to.equal(15000);
      expect(await hype.balanceOf(credit.target)).to.equal(u(180));
    });

    it("borrower counters a lend offer; proposer can withdraw before acceptance", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(10000, 6), collateral: u(400) }), ethers.ZeroAddress, await exp(), true);
      await credit.connect(borrower).proposeCounter(1, terms({ principal: u(3000, 6), collateral: u(100), aprBps: 9000 }), await exp());
      await expect(credit.connect(other).acceptCounter(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NotMaker");
      await expect(credit.connect(other).withdrawCounter(1)).to.be.revertedWithCustomError(credit, "NotProposer");
      const h0 = await hype.balanceOf(borrower.address);
      await credit.connect(borrower).withdrawCounter(1);
      expect((await hype.balanceOf(borrower.address)) - h0).to.equal(u(100));
      await expect(credit.connect(lender).acceptCounter(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NotOpen");

      await credit.connect(borrower).proposeCounter(1, terms({ principal: u(3000, 6), collateral: u(100), aprBps: 9000 }), await exp());
      await credit.connect(lender).acceptCounter(2, NO_PRICE, NO_PRICE);
      expect((await credit.getOffer(1)).remaining).to.equal(u(7000, 6));
    });

    it("counters can't change tokens", async () => {
      await credit.connect(borrower).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(lender).proposeCounter(1, terms({ collToken: kntq.target }), await exp())).to.be.revertedWithCustomError(credit, "TermsMismatch");
    });
  });

  // ---------------------------------------------------------------- threshold loans and pricing

  describe("liquidation threshold", () => {
    // Borrower locks 200 HYPE ($10,000 at $50) for 5,000 USDC: 50% LTV. Threshold 80%, bonus 5%.
    const open = async (o = {}) => {
      await credit.connect(borrower).createOffer(false, terms({ thresholdBps: 8000, bonusBps: 500, ...o }), ethers.ZeroAddress, await exp(), false);
      await takePriced(1, o.principal ?? u(5000, 6), o.hypeUsd ?? 50);
    };

    const liq = async (hypeUsd, opts = {}) => {
      const kc = opts.kc ?? (await signPrice(hype.target, hypeUsd));
      const kl = opts.kl ?? (await signPrice(usdc.target, 1));
      const rs = opts.rs ?? [["HYPE", hypeUsd], ["USDC", 1]];
      return withRedstone(opts.from ?? other, "liquidate", [1, kc, kl], rs, opts.rsTs);
    };

    it("refuses tokens and thresholds outside the allowlist", async () => {
      await expect(credit.connect(borrower).createOffer(false, terms({ thresholdBps: 9100, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
      const other18 = await (await ethers.getContractFactory("MockERC20")).deploy("X", "X", 18);
      await expect(credit.connect(borrower).createOffer(false, terms({ collToken: other18.target }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "TokenNotAllowed");
      await credit.setAllowedTokens([other18.target], true);
      await expect(credit.connect(borrower).createOffer(false, terms({ collToken: other18.target, thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
      await expect(credit.connect(borrower).createOffer(false, terms({ thresholdBps: 8000, bonusBps: 2500 }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "BadTerms");
    });

    it("enforces per-loan and total caps", async () => {
      await credit.connect(borrower).createOffer(false, terms({ principal: u(10001, 6), collateral: u(500), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await expect(takePriced(1, u(10001, 6))).to.be.revertedWithCustomError(credit, "CapExceeded");
      await credit.setCaps(usdc.target, u(10001, 6), u(10000, 6));
      await expect(takePriced(1, u(10001, 6))).to.be.revertedWithCustomError(credit, "CapExceeded");
    });

    it("a healthy loan can't be liquidated", async () => {
      await open();
      await expect(liq(50)).to.be.revertedWithCustomError(credit, "Healthy");
      await hfeed.set(f8(34.5));
      await expect(liq(34.5)).to.be.revertedWithCustomError(credit, "Healthy"); // 5,493 debt incl. full interest: ~79.6% LTV
    });

    it("on a breach the lender gets debt + interest + bonus in collateral, the rest goes back", async () => {
      await open();
      await time.increase(10 * DAY);
      await hfeed.set(f8(30));
      const l0 = await hype.balanceOf(lender.address);
      const b0 = await hype.balanceOf(borrower.address);
      await expect(liq(30)).to.emit(credit, "LoanLiquidated");
      const toLender = (await hype.balanceOf(lender.address)) - l0;
      const toBorrower = (await hype.balanceOf(borrower.address)) - b0;
      // debt = 5,000 + 493.15 full interest = 5,493.15 USD; +5% = 5,767.81 USD = 192.26 HYPE at $30
      expect(toLender).to.be.closeTo(u(192.26), u(0.05));
      expect(toLender + toBorrower).to.equal(u(200));
      expect(await hype.balanceOf(credit.target)).to.equal(0);
      expect(await credit.thresholdOutstanding(usdc.target)).to.equal(0);
      expect((await credit.getLoan(1)).status).to.equal(4n);
    });

    it("BONUS_ALL gives the lender every token", async () => {
      await open({ bonusBps: BONUS_ALL });
      await hfeed.set(f8(30));
      const l0 = await hype.balanceOf(lender.address);
      await liq(30);
      expect((await hype.balanceOf(lender.address)) - l0).to.equal(u(200));
    });

    it("payout is capped at the collateral when the price gaps through 100% LTV", async () => {
      await open();
      await hfeed.set(f8(20));
      const b0 = await hype.balanceOf(borrower.address);
      await liq(20);
      expect(await hype.balanceOf(borrower.address)).to.equal(b0);
    });

    it("a lying keeper alone can't trigger a false breach: the trigger is max(K, F)", async () => {
      await open();
      // HYPE really $50 (F); the keeper signs $20: the loan is healthy at the higher price
      await expect(liq(50, { kc: await signPrice(hype.target, 20) })).to.be.revertedWithCustomError(credit, "Healthy");
    });

    it("a stuck or wrong F alone can't trigger a breach either", async () => {
      await open();
      await hfeed.set(f8(20));
      await expect(liq(50)).to.be.revertedWithCustomError(credit, "Healthy");
    });

    it("rejects stale or wrongly signed keeper prices", async () => {
      await open();
      await hfeed.set(f8(30));
      const old = await signPrice(hype.target, 30, (await time.latest()) - 120);
      await expect(liq(30, { kc: old })).to.be.reverted;
      const forged = { ...(await signPrice(hype.target, 30)), price: u(29) };
      await expect(liq(30, { kc: forged })).to.be.revertedWithCustomError(pm, "BadKeeperSignature");
    });

    it("ZC-H-03: the keeper price can't be left out", async () => {
      await open();
      await hfeed.set(f8(30));
      await expect(liq(30, { kc: NO_PRICE })).to.be.revertedWithCustomError(credit, "NotLender");
      await expect(liq(30, { kc: NO_PRICE, from: lender })).to.be.revertedWithCustomError(pm, "NotEnoughSources");
    });

    it("accepts prices signed by the keeper service's own code", async () => {
      const k = await import("../../keeper/keeper.mjs");
      await open();
      await hfeed.set(f8(30));
      const ts = await time.latest();
      const sig = async (token, usd) => {
        const price = k.toE18(String(usd));
        return { price, timestamp: ts, signature: await keeper.signMessage(k.digest(31337n, pm.target, token, price, ts)) };
      };
      await expect(liq(30, { kc: await sig(hype.target, 30), kl: await sig(usdc.target, 1) })).to.emit(credit, "LoanLiquidated");
      expect(k.ltvBps({ debt: u(5000, 6), loanDec: 6, pLoan: u(1), coll: u(200), collDec: 18, pColl: u(30) })).to.equal(8333n);
    });

    it("C1: refuses a loan that would open at its level, full interest counted", async () => {
      // 1,000 USDC on 19.9 HYPE at $66.6 (75.45% on principal), 20% APR for 365 days: 90.54% with interest
      await credit.setThresholdToken(hype.target, 9000);
      await hfeed.set(f8(66.6));
      await credit.connect(borrower).createOffer(false, terms({ principal: u(1000, 6), collateral: u(19.9), aprBps: 2000, duration: 365 * DAY, thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await expect(takePriced(1, u(1000, 6), 66.6)).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
      // the same loan for 30 days opens at ~77% and is accepted
      await credit.connect(borrower).createOffer(false, terms({ principal: u(1000, 6), collateral: u(19.9), aprBps: 2000, duration: 30 * DAY, thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await expect(takePriced(2, u(1000, 6), 66.6)).to.emit(credit, "LoanOpened");
    });

    it("C1: a threshold loan can't open without prices", async () => {
      await credit.connect(borrower).createOffer(false, terms({ thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(lender).take(1, u(5000, 6), NO_PRICE, NO_PRICE)).to.be.reverted;
    });

    describe("audit 3 M-10: trigger at max(K, F), lender paid at the lower price floored 5% under the trigger", () => {
      // 5,000 KNTQ ($10,000 at $2) for 5,000 USDC, threshold 80%, bonus 5%: 5,493.15 owed, 5,767.81 with the bonus
      const openK = async () => {
        await credit.connect(borrower).createOffer(false, terms({ collToken: kntq.target, collateral: u(5000), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
        return withRedstone(lender, "take", [1, u(5000, 6), await signPrice(kntq.target, 2), await signPrice(usdc.target, 1)], [["USDC", 1]]);
      };
      const liqK = async (kntqUsd, from = other) => withRedstone(from, "liquidate", [1, await signPrice(kntq.target, kntqUsd), await signPrice(usdc.target, 1)], [["USDC", 1]]);
      const owedAt = (usd) => (u(5767.81) * 10000n) / BigInt(Math.round(usd * 10000));

      it("the report's test: a borrower lifts K over F and liquidates its own loan; the lender gets debt plus bonus at F", async () => {
        await openK();
        for (const lift of [1.03, 1.05]) {
          const snap = await (await import("@nomicfoundation/hardhat-network-helpers")).takeSnapshot();
          await kfeed.set(f8(1.3)); // F at $1.30: past the level (about $1.373)
          const l0 = await kntq.balanceOf(lender.address);
          await liqK(1.3 * lift, borrower);
          expect((await kntq.balanceOf(lender.address)) - l0).to.be.closeTo(owedAt(1.3), u(1));
          await snap.restore();
        }
      });

      it("K and F more than 5.26% apart: the floor holds the pay price at 95% of the trigger", async () => {
        await openK();
        await kfeed.set(f8(1.2));
        const l0 = await kntq.balanceOf(lender.address);
        await liqK(1.32); // K 10% over F: trigger $1.32, pay at max($1.20, 0.95 x $1.32 = $1.254)
        expect((await kntq.balanceOf(lender.address)) - l0).to.be.closeTo(owedAt(1.254), u(1));
      });

      it("a lender who pushes K under F gains at most 5.3% more collateral", async () => {
        await openK();
        await kfeed.set(f8(1.3)); // the loan is past its level at F
        const atF = owedAt(1.3);
        const l0 = await kntq.balanceOf(lender.address);
        await liqK(1.0, lender); // K pushed 23% under F: pay floored at 0.95 x $1.30
        const got = (await kntq.balanceOf(lender.address)) - l0;
        expect(got).to.be.closeTo(owedAt(1.235), u(1));
        expect((got * 10000n) / atF).to.be.lte(10527n);
      });

      it("opens are valued at min(K, F), and refused while F is invalid", async () => {
        await kfeed.set(f8(1.9));
        // 3,750 KNTQ: 73.2% at K ($2), 77.1% at F ($1.90), past the 75% an open may reach: refused
        await credit.connect(borrower).createOffer(false, terms({ collToken: kntq.target, collateral: u(3750), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
        await expect(withRedstone(lender, "take", [1, u(5000, 6), await signPrice(kntq.target, 2), await signPrice(usdc.target, 1)], [["USDC", 1]])).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
        await credit.connect(borrower).createOffer(false, terms({ collToken: kntq.target, collateral: u(5000), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(2 * DAY), false);
        await time.increase(22_201);
        await expect(withRedstone(lender, "take", [2, u(5000, 6), await signPrice(kntq.target, 2), await signPrice(usdc.target, 1)], [["USDC", 1]])).to.be.revertedWithCustomError(pm, "StaleFeed");
      });

      it("KNTQ waits while F is invalid, unless the Safe turns its \"K alone\" on", async () => {
        await openK();
        await time.increase(22_201);
        await expect(liqK(1.2)).to.be.revertedWithCustomError(pm, "StaleFeed");
        await pm.setKeeperAlone(kntq.target, true);
        await expect(liqK(1.2)).to.emit(credit, "LoanLiquidated");
      });
    });

    it("audit 3 M-19: without a keeper price (route B) only the lender may liquidate", async () => {
      await open();
      await time.increase(181);
      await pm.armFallback(hype.target);
      await time.increase(120);
      await pm.armFallback(hype.target);
      await hfeed.set(f8(30)); // RedStone pushes after the arm
      await expect(liq(30, { kc: NO_PRICE, kl: NO_PRICE })).to.be.revertedWithCustomError(credit, "NotLender");
      await expect(liq(30, { kc: NO_PRICE, kl: NO_PRICE, from: lender })).to.emit(credit, "LoanLiquidated");
    });

    it("C19: ltvBps on dust collateral answers the maximum instead of panicking", async () => {
      await credit.connect(lender).createOffer(true, terms({ collToken: kntq.target, collateral: 1n }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(borrower).take(1, u(5000, 6), NO_PRICE, NO_PRICE);
      await kfeed.set(f8(0.5)); // 1 wei of a token under $1 is worth 0 in 18-decimal USD
      expect(await credit.ltvBps(1, await signPrice(kntq.target, 0.5), NO_PRICE)).to.equal(ethers.MaxUint256);
    });

    it("CK10: an older keeper signature than one already used is refused", async () => {
      await open(); // records the keeper timestamp used at opening
      await hfeed.set(f8(30));
      const old = await signPrice(hype.target, 30, (await time.latest()) - 12); // past the 10 s room (audit 3 L-02)
      await expect(liq(30, { kc: old })).to.be.revertedWithCustomError(credit, "OldKeeperPrice");
      await expect(liq(30)).to.emit(credit, "LoanLiquidated");
    });

    it("CK5: a minimum principal for offers, counters and partial takes", async () => {
      await credit.setMinPrincipal(usdc.target, u(10, 6));
      await expect(credit.connect(borrower).createOffer(false, terms({ principal: u(9, 6) }), ethers.ZeroAddress, await exp(), false)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      await credit.connect(lender).createOffer(true, terms({ principal: u(25, 6), collateral: u(1) }), ethers.ZeroAddress, await exp(), true);
      await expect(credit.connect(borrower).take(1, u(5, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      // ZC-M-02: a partial take leaves at least the minimum, so no dust stands in the way of the rest
      await expect(credit.connect(borrower).take(1, u(20, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      await credit.connect(borrower).take(1, u(15, 6), NO_PRICE, NO_PRICE);
      await credit.connect(borrower).take(1, u(10, 6), NO_PRICE, NO_PRICE); // the rest can be taken whole
    });

    it("pause stops liquidations; repay still works", async () => {
      await open();
      await hfeed.set(f8(30));
      await credit.pause();
      await expect(liq(30)).to.be.reverted;
      await credit.connect(borrower).repay(1);
      expect((await credit.getLoan(1)).status).to.equal(2n);
    });

    it("only the owner can configure prices, caps and fees", async () => {
      await expect(credit.connect(other).setFee(10, other.address)).to.be.revertedWithCustomError(credit, "OwnableUnauthorizedAccount");
      await expect(credit.setFee(101, owner.address)).to.be.revertedWithCustomError(credit, "FeeTooHigh");
      await expect(pm.connect(other).setKeeperSigner(other.address)).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
      const cfg = await pm.config(usdc.target);
      await expect(pm.configureToken(usdc.target, { ...cfg.toObject(), feed: ethers.ZeroAddress, feedMaxAge: 0 })).to.be.revertedWithCustomError(pm, "BadConfig");
    });
  });

  // ---------------------------------------------------------------- invariant

  it("invariant: the contract always holds exactly what offers, counters, loans and parked funds owe", async () => {
    let seed = 7;
    const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    const actors = [lender, borrower, other];

    const check = async () => {
      let owedU = 0n, owedH = 0n;
      for (let i = 1n; i <= (await credit.offerCount()); i++) {
        const o = await credit.getOffer(i);
        if (o.open) o.isLend ? (owedU += o.remaining) : (owedH += o.remaining);
      }
      for (let i = 1n; i <= (await credit.counterCount()); i++) {
        const c = await credit.getCounter(i);
        if (!c.open) continue;
        (await credit.getOffer(c.offerId)).isLend ? (owedH += c.t.collateral) : (owedU += c.t.principal);
      }
      for (let i = 1n; i <= (await credit.loanCount()); i++) {
        const L = await credit.getLoan(i);
        if (L.status === 1n) owedH += L.t.collateral;
      }
      expect(await usdc.balanceOf(credit.target)).to.equal(owedU);
      expect(await hype.balanceOf(credit.target)).to.equal(owedH);
    };

    for (let step = 0; step < 150; step++) {
      const a = actors[rnd(3)];
      const op = rnd(7);
      try {
        if (op === 0) await credit.connect(a).createOffer(true, terms({ principal: u(1000 + rnd(9000), 6), collateral: u(40 + rnd(400)) }), ethers.ZeroAddress, await exp(90 * DAY), true);
        else if (op === 1) await credit.connect(a).createOffer(false, terms({ principal: u(1000 + rnd(5000), 6), collateral: u(40 + rnd(300)) }), ethers.ZeroAddress, await exp(90 * DAY), false);
        else if (op === 2) { const n = await credit.offerCount(); if (n) { const id = 1n + BigInt(rnd(Number(n))); const o = await credit.getOffer(id); await credit.connect(a).take(id, o.isLend ? o.remaining / 2n + 1n : o.t.principal, NO_PRICE, NO_PRICE); } }
        else if (op === 3) { const n = await credit.loanCount(); if (n) await credit.connect(a).repay(1n + BigInt(rnd(Number(n)))); }
        else if (op === 4) { const n = await credit.offerCount(); if (n) await credit.connect(a).cancelOffer(1n + BigInt(rnd(Number(n)))); }
        else if (op === 5) { const n = await credit.offerCount(); if (n) await credit.connect(a).matchOffers(1n + BigInt(rnd(Number(n))), 1n + BigInt(rnd(Number(n)))); }
        else { await time.increase(rnd(8) * DAY); const n = await credit.loanCount(); if (n) await credit.connect(a).claimDefault(1n + BigInt(rnd(Number(n)))); }
      } catch (_) {
        // reverted actions are fine; the invariant must hold either way
      }
      await check();
    }
    console.log("      loans opened:", await credit.loanCount()); expect(await credit.loanCount()).to.be.greaterThan(3n);
  });
});
