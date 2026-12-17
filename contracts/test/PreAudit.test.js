// Hardening before the Zero Cool fix review (credit-contracts @ e2dd73d):
//  - an open is never valued above a newer keeper price that is already on chain (ZC-M-14, M-19; it makes the
//    15 seconds of room the internal audit's A-3 gave an open harmless);
//  - a payout parked while the token's balance can't be read keeps no cash for its claim: never an amount that
//    depends on what was left in memory (ZC-M-09, M-37), and never cash that was not seen (pre-audit M-A);
//  - a token is listed only with the decimals of the token its pool quotes it in (pre-audit N-05).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("Hardening before the fix review", () => {
  let pm, pool, credit, hype, usdc, owner, lp, bob, carol, liq, keeper, feeTo, lender, hfeed, ufeed;

  const sign = async (token, usd, ts) => {
    ts = ts ?? (await time.latest());
    const price = u(usd);
    const inner = ethers.keccak256(
      coder.encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts])
    );
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const kh = (usd, ts) => sign(hype.target, usd, ts);
  const terms = (o) => ({ loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 0, duration: 30 * DAY, thresholdBps: 0, bonusBps: 0, ...o });
  const exp = async () => (await time.latest()) + 3600;
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 0, twapPeriod: 600, quoteDecimals: 6, ...o });

  beforeEach(async () => {
    [owner, lp, bob, carol, liq, keeper, feeTo, lender] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));

    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMinDebt(u(10, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    await credit.setMinPrincipal(usdc.target, u(10, 6));

    for (const s of [lp, bob, carol, liq, lender]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await hype.mint(s.address, u(1_000_000));
      for (const c of [pool, credit]) {
        await usdc.connect(s).approve(c.target, ethers.MaxUint256);
        await hype.connect(s).approve(c.target, ethers.MaxUint256);
      }
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  describe("an open is never valued above a newer keeper price that is already on chain", () => {
    // The pool and the feed have not followed the market yet: the pool stays at $50 and HYPE has no feed here.
    // The keeper keeps signing through a fall in steps, and its heartbeats put each new price on chain.

    it("Pool: a borrow on a price from before the fall is valued at the newest keeper price on chain", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      const before = await kh(50, t); // fetched by bob's app before the fall
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(49.3, t + 5));
      await time.setNextBlockTimestamp(t + 10);
      await pm.heartbeat(hype.target, await kh(48.6, t + 10));
      // 100 HYPE at $50 would carry 3,750 USDC at 75%; at $48.60 it carries 3,645
      await time.setNextBlockTimestamp(t + 12);
      await expect(pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, before, NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await time.setNextBlockTimestamp(t + 13);
      await pool.connect(bob).borrow(hype.target, u(3_640, 6), bob.address, before, NO_PRICE);
      // the older signature did not move the record back
      expect(await pm.lastKeeperAlive(hype.target)).to.equal(BigInt(t + 10));
      expect(await pm.lastKeeperPrice(hype.target)).to.equal(u(48.6));
    });

    it("Pool: the same for a collateral withdrawal with debt", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await pool.connect(bob).borrow(hype.target, u(3_000, 6), bob.address, await kh(50), NO_PRICE);
      const t = await time.latest();
      const before = await kh(50, t);
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(48.6, t + 5));
      // 3,000 USDC needs 80 HYPE at $50 and 82.31 at $48.60: taking 19 out leaves 81
      await time.setNextBlockTimestamp(t + 6);
      await expect(pool.connect(bob).withdrawCollateral(hype.target, u(19), bob.address, before, NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await time.setNextBlockTimestamp(t + 7);
      await pool.connect(bob).withdrawCollateral(hype.target, u(17), bob.address, before, NO_PRICE);
    });

    it("Credit: a lender can't take a borrow offer on the price from before the fall once a newer one is on chain", async () => {
      // 1,000 USDC on 23.7 HYPE with a 90% level: 84.4% at $50, under the 85% an open allows
      const T = terms({ collateral: u(23.7), thresholdBps: 9000, bonusBps: 500 });
      await credit.connect(bob).createOffer(false, T, ethers.ZeroAddress, await exp(), false);
      const t = await time.latest();
      const before = await kh(50, t);
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(46.5, t + 5)); // 90.7% at this price: past the level
      await time.setNextBlockTimestamp(t + 6);
      await expect(credit.connect(lender).take(1, u(1_000, 6), before, NO_PRICE)).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
      expect((await credit.getOffer(1)).open).to.equal(true);
    });

    it("without a newer price on chain an open is valued as before", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      const mine = await kh(50, t);
      await time.setNextBlockTimestamp(t + 12);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, mine, NO_PRICE);
      const T = terms({ collateral: u(23.7), thresholdBps: 9000, bonusBps: 500 });
      await credit.connect(carol).createOffer(false, T, ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(50), NO_PRICE);
    });

    it("a newer price that is higher raises nothing", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      const mine = await kh(50, t);
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(50.7, t + 5));
      await time.setNextBlockTimestamp(t + 6);
      await expect(pool.connect(bob).borrow(hype.target, u(3_760, 6), bob.address, mine, NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await time.setNextBlockTimestamp(t + 7);
      await pool.connect(bob).borrow(hype.target, u(3_740, 6), bob.address, mine, NO_PRICE);
    });

    it("the newest signature is bounded by no older record: it replaces it", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(48.6, t + 5)); // a dip the keeper signed
      await time.setNextBlockTimestamp(t + 10);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(50, t + 10), NO_PRICE); // the price is back
      expect(await pm.lastKeeperAlive(hype.target)).to.equal(BigInt(t + 10));
      expect(await pm.lastKeeperPrice(hype.target)).to.equal(u(50));
    });

    it("relaying newer signatures at the market price costs other users nothing (A-3 holds)", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      const mine = await kh(50, t);
      for (let i = 1; i <= 2; i++) {
        await time.setNextBlockTimestamp(t + 5 * i);
        await pm.connect(carol).heartbeat(hype.target, await kh(50, t + 5 * i));
      }
      await time.setNextBlockTimestamp(t + 12);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, mine, NO_PRICE);
    });

    it("a liquidation is priced as before, whatever the record says", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(50), NO_PRICE); // 74% at $50
      const t = await time.latest();
      const k = await kh(49, t); // 75.5% at $49: healthy (80% liquidates)
      await time.setNextBlockTimestamp(t + 5);
      await pm.heartbeat(hype.target, await kh(46, t + 5)); // newer and lower, on PriceModule only
      await time.setNextBlockTimestamp(t + 6);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, k, NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
    });

    it("a token listed again after it was disabled has no record: an open is not valued at zero", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await pm.heartbeat(hype.target, await kh(50));
      await pm.disableToken(hype.target);
      expect(await pm.lastKeeperPrice(hype.target)).to.equal(0n);
      const t = await time.latest();
      const mine = await kh(50, t); // signed before the token is listed again
      await time.setNextBlockTimestamp(t + 2);
      await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
      expect(await pm.lastKeeperAlive(hype.target)).to.equal(BigInt(t + 2));
      await time.setNextBlockTimestamp(t + 3);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, mine, NO_PRICE);
    });
  });

  describe("a payout parked while the balance can't be read keeps no cash that was not seen (pre-audit M-A)", () => {
    let B;
    const fund = async (tok, who, amt) => {
      for (const s of who) {
        await tok.mint(s.address, amt);
        await tok.connect(s).approve(credit.target, ethers.MaxUint256);
      }
    };
    beforeEach(async () => {
      B = await (await ethers.getContractFactory("BlindToken")).deploy();
      await credit.setAllowedTokens([B.target], true);
      await fund(B, [bob, lender], u(10_000, 6));
      // the lender lends 1,000 USDC against 2,000 of the token as collateral
      await credit.connect(lender).createOffer(true, terms({ collToken: B.target, collateral: u(2_000, 6) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
    });

    it("the collateral of a repaid loan", async () => {
      await B.set(true, false, false); // balanceOf too heavy for the limited read
      await credit.connect(bob).repay(1);
      await B.set(false, false, false);
      expect(await credit.claimable(bob.address, B.target)).to.equal(u(2_000, 6));
      expect(await credit.reserved(B.target)).to.equal(0n);
      expect(await credit.reservedOf(bob.address, B.target)).to.equal(0n);
      await credit.connect(bob).withdrawClaimable(B.target);
      expect(await credit.reserved(B.target)).to.equal(0n);
      expect(await B.balanceOf(credit.target)).to.equal(0n);
    });

    it("the collateral of a defaulted loan (once, 1 unit was kept: the amount came from what memory held)", async () => {
      await time.increase(30 * DAY + 3 * DAY + 1);
      await credit.connect(lender).claimDefault(1);
      await time.increase(3 * DAY + 1); // the 72 h notice (audit 3 M-03)
      await B.set(true, false, false);
      await credit.connect(lender).claimDefault(1);
      await B.set(false, false, false);
      expect(await credit.claimable(lender.address, B.target)).to.equal(u(2_000, 6));
      expect(await credit.reserved(B.target)).to.equal(0n);
      expect(await credit.reservedOf(lender.address, B.target)).to.equal(0n);
      await credit.connect(lender).withdrawClaimable(B.target);
      expect(await credit.reserved(B.target)).to.equal(0n);
      expect(await B.balanceOf(credit.target)).to.equal(0n);
    });
  });

});
