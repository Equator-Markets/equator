// Regression tests for the fixes to the internal security audit of credit-contracts @ ca6fb59.
// One block per finding: C-11 and C-26 (dust and minDebt), C-06 (liquidation bonus), C-02 (pegged keeper
// timestamp), C-04 (keeper-less liquidation path and heartbeat), C-15 (USDC depeg
// breaker), N-01 (opening margin), N-04 (no renounceOwnership) and the contract side of C-01 (no pegged collateral,
// no lowering of liqLtv / backstopLtv under open debt). C-03 is covered by the max(K, F) liquidation tests in
// EquatorPool.test.js and EquatorCredit.test.js.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const id32 = (s) => ethers.encodeBytes32String(s);

describe("Audit fixes", () => {
  let pm, pool, credit, otc, hype, mon, usdc, mfeed, owner, lp, bob, liq, keeper, feeTo, lender, hfeed, ufeed;
  let hypeUsd;

  const sign = async (token, usd, ts) => {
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
  const setHype = async (usd) => {
    hypeUsd = usd;
    await hfeed.set(f8(usd));
  };
  const kh = () => sign(hype.target, hypeUsd);
  const usdcBal = (a) => usdc.balanceOf(a.address);
  const events = async (tx, c = pool) =>
    (await (await tx).wait()).logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter(Boolean);

  beforeEach(async () => {
    [owner, lp, bob, liq, keeper, feeTo, lender] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    mon = await T.deploy("Montra", "MONTRA", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    mfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    hypeUsd = 50;

    // the production shape: USDC pegged (the USD token), WHYPE with route B and K alone, MONTRA with neither
    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, feed: ethers.ZeroAddress, feedMaxAge: 0, ...o });
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ maxDeviationBps: 150, feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);
    await pm.configureToken(mon.target, cfg({ maxDeviationBps: 500, feed: mfeed.target, feedMaxAge: 22_200 }));

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMinDebt(u(10, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target, mon.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([hype.target, usdc.target], true);

    for (const s of [lp, bob, liq, keeper, lender]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await hype.mint(s.address, u(1_000_000));
      for (const c of [pool, credit]) {
        await usdc.connect(s).approve(c.target, ethers.MaxUint256);
        await hype.connect(s).approve(c.target, ethers.MaxUint256);
      }
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  const open = async (coll, debt, who = bob) => {
    await pool.connect(who).supplyCollateral(hype.target, coll, who.address);
    await pool.connect(who).borrow(hype.target, debt, who.address, await kh(), NO_PRICE);
  };

  describe("C-11 / C-26: no dust positions, and dust is never handed over for free", () => {
    it("a partial repay can't leave less than minDebt; a full repay or one that leaves the floor works", async () => {
      await open(u(10), u(100, 6));
      await expect(pool.connect(bob).repay(hype.target, u(95, 6), bob.address)).to.be.revertedWithCustomError(pool, "BelowMinimum");
      await expect(pool.connect(bob).repay(hype.target, u(100, 6) - 1n, bob.address)).to.be.revertedWithCustomError(pool, "BelowMinimum");
      await pool.connect(bob).repay(hype.target, u(90, 6), bob.address);
      expect(await pool.debtOf(hype.target, bob.address)).to.be.gte(u(10, 6));
      // a debt already under the floor (the owner raised it) can still be paid down in part
      await pool.setMinDebt(u(25, 6));
      await pool.connect(bob).repay(hype.target, u(5, 6), bob.address);
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
    });

    it("a borrow or a withdrawal can't leave collateral worth under DUST_USD / (1 - maxLtv) ($4 at 75%)", async () => {
      await pool.setMinDebt(u(1, 6)); // even with the lowest floor on the debt
      await open(u(0.1), u(1, 6)); // $5 of WHYPE, 20% LTV
      await expect(pool.connect(bob).withdrawCollateral(hype.target, u(0.03), bob.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(bob).withdrawCollateral(hype.target, u(0.015), bob.address, await kh(), NO_PRICE); // $4.25 left
      await pool.connect(liq).supplyCollateral(hype.target, u(0.07), liq.address); // $3.50
      await expect(pool.connect(liq).borrow(hype.target, u(1, 6), liq.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
    });

    it("the audit's four-step dust build is refused at the repay (borrow 10, repay 9.25)", async () => {
      await open(u(0.3), u(10, 6));
      await expect(pool.connect(bob).repay(hype.target, u(9.25, 6), bob.address)).to.be.revertedWithCustomError(pool, "BelowMinimum");
    });

    it("collateral already worth under $1: the liquidator pays what it covers, only the rest is written off", async () => {
      await pool.setMinDebt(u(1, 6));
      await open(u(0.1), u(3.5, 6)); // $5 at $50, 70%
      await setHype(9); // $0.90 of collateral against 3.5 USDC
      const u0 = await usdcBal(liq);
      const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE));
      const paid = u0 - (await usdcBal(liq));
      // $0.90 at the 2% floor bonus: 0.90 / 1.02 = 0.882 USDC (it was 0)
      expect(paid).to.be.closeTo(u(0.8823, 6), u(0.002, 6));
      const bad = ev.find((e) => e.name === "BadDebt");
      expect(bad.args.covered + bad.args.socialised).to.be.closeTo(u(3.5, 6) - paid, 2n);
      expect((await pool.positions(hype.target, bob.address)).collateral).to.equal(0n);
    });

    it("the dust charge respects maxRepay", async () => {
      await pool.setMinDebt(u(1, 6));
      await open(u(0.1), u(3.5, 6));
      await setHype(9);
      const u0 = await usdcBal(liq);
      await pool.connect(liq).liquidate(hype.target, bob.address, u(0.5, 6), await kh(), NO_PRICE);
      expect(u0 - (await usdcBal(liq))).to.equal(u(0.5, 6));
    });
  });

  describe("C-06: lenders don't pay the liquidation bonus while the collateral covers the debt", () => {
    const build = async () => {
      await setHype(100);
      await open(u(100), u(7_400, 6)); // 74%
      await setHype(77); // $7,700 against $7,400: 96.1%, under 1/(1+5%)
    };

    it("a full liquidation at ~96% LTV: the debt is repaid in full, no bad debt, the bonus is the surplus", async () => {
      await build();
      const a0 = await pool.totalAssets();
      const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE));
      expect(ev.find((e) => e.name === "BadDebt")).to.equal(undefined);
      const l = ev.find((e) => e.name === "Liquidated");
      expect(l.args.repaid).to.be.closeTo(u(7_400, 6), u(0.01, 6));
      expect(l.args.bonusBps).to.be.within(400n, 406n); // (7,700 - 7,400) / 7,400 = 4.05%, not 5%
      expect(await pool.totalAssets()).to.be.gte(a0 - 2n);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
    });

    it("split into 2,000 USDC pieces, the LPs still lose nothing", async () => {
      await build();
      const a0 = await pool.totalAssets();
      while ((await pool.debtOf(hype.target, bob.address)) > 0n) {
        const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, u(2_000, 6), await kh(), NO_PRICE));
        expect(ev.find((e) => e.name === "BadDebt")).to.equal(undefined);
      }
      expect(await pool.totalAssets()).to.be.gte(a0 - 10n);
    });

    it("the bonus never goes under MIN_BONUS_BPS, so an underwater loan is still worth liquidating", async () => {
      await build();
      await setHype(70); // $7,000 against $7,400
      const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE));
      const l = ev.find((e) => e.name === "Liquidated");
      expect(l.args.bonusBps).to.equal(200n);
      expect(l.args.repaid).to.be.closeTo(u("6862.745098", 6), u(0.5, 6));
    });
  });

  describe("C-26: a liquidation doesn't leave less than minDebt open", () => {
    it("a partial liquidation that would leave 5.8 USDC repays all 12 when maxRepay allows", async () => {
      await open(u(0.4), u(12, 6)); // $20 at $50, 60%
      await setHype(37); // $14.80: 81.1%
      const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE));
      expect(ev.find((e) => e.name === "Liquidated").args.repaid).to.be.closeTo(u(12, 6), 2n);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
    });

    it("with a smaller maxRepay (a backstop's budget) the partial liquidation still goes ahead", async () => {
      await open(u(0.4), u(12, 6));
      await setHype(37);
      const ev = await events(pool.connect(liq).liquidate(hype.target, bob.address, u(7, 6), await kh(), NO_PRICE));
      expect(ev.find((e) => e.name === "Liquidated").args.repaid).to.be.closeTo(u(6.19, 6), u(0.05, 6));
    });
  });

  describe("C-02: a pegged token's keeper timestamp is never recorded", () => {
    const PIN = { price: 0, timestamp: 2n ** 64n - 1n, signature: "0x" };
    it("Pool: a junk far-future USDC timestamp is ignored, and a real one still works afterwards", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(10), bob.address);
      await pool.connect(bob).borrow(hype.target, u(100, 6), bob.address, await kh(), PIN);
      expect(await pool.lastKeeperTs(usdc.target)).to.equal(0n);
      await pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, await kh(), await sign(usdc.target, 1));
      expect(await pool.lastKeeperTs(usdc.target)).to.equal(0n);
    });
    it("Credit: the same on a level-loan opening", async () => {
      await credit.connect(bob).createOffer(false, { loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 0, duration: 30 * DAY, thresholdBps: 9000, bonusBps: 500 }, ethers.ZeroAddress, (await time.latest()) + 3600, false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), PIN);
      expect(await credit.lastKeeperTs(usdc.target)).to.equal(0n);
    });
  });

  describe("C-04: liquidations go on while the keeper is down (route B)", () => {
    const NO = (who = liq) => pool.connect(who).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE);
    /** No heartbeat for KEEPER_SILENCE, the route armed, ARM_DELAY passed. */
    const silence = async () => {
      await time.increase(3 * 60 + 1);
      await pm.connect(liq).armFallback(hype.target);
      await time.increase(2 * 60);
    };
    const beat = async (usd) => pm.heartbeat(hype.target, await sign(hype.target, usd));

    it("Pool: silence, then armed, then ARM_DELAY: a liquidation with no keeper price is priced at F (ZC-M-11)", async () => {
      await open(u(100), u(3_500, 6)); // 70% at $50
      await setHype(44);
      await beat(44); // the last word from the keeper: $44
      await setHype(42); // 83.3%
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await expect(pm.armFallback(hype.target)).to.be.revertedWithCustomError(pm, "BadConfig"); // the keeper is not silent
      await time.increase(3 * 60 + 1);
      // silence alone opens nothing (a chain stop looks the same): somebody has to arm the route, and it opens
      // ARM_DELAY later
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await expect(pm.connect(liq).armFallback(hype.target)).to.emit(pm, "FallbackArmed");
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await time.increase(2 * 60);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      // the feed's answer is from before the arm: it does not count (audit 3 M-12)
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // a new answer at $43.80: 79.9%, no breach
      await hfeed.set(f8(43.8));
      await expect(NO()).to.be.revertedWithCustomError(pool, "Healthy");
      await hfeed.set(f8(42));
      const ev = await events(NO());
      expect(ev.find((e) => e.name === "Liquidated")).to.not.equal(undefined);
    });

    it("ZC-M-11: a keeper that is alive closes an armed route with one heartbeat (after a chain stop, say)", async () => {
      await open(u(100), u(3_500, 6));
      await setHype(42);
      await time.increase(3 * 3600); // the chain stood still: the clock shows a silence the keeper never had
      await pm.connect(liq).armFallback(hype.target);
      const armed = await pm.fallbackArmedAt(hype.target);
      await time.increase(30);
      await pm.connect(liq).armFallback(hype.target); // a second call keeps the arm, it does not move its start
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(armed);
      await time.increase(60);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await beat(50); // the keeper's first heartbeat on the restarted chain
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(0n);
      expect(await pm.lastArmCall(hype.target)).to.equal(0n);
      await time.increase(2 * 60);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
    });

    it("the route is only for a token whose routeB switch is on, and an arm lapses 3 minutes after its last call", async () => {
      // MONTRA: route B off
      await time.increase(3 * 60 + 1);
      await expect(pm.armFallback(mon.target)).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(pm.getRiskPrices(mon.target, usdc.target, NO_PRICE, NO_PRICE, true)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // WHYPE: armed and open, then no call for more than KEEPER_SILENCE: closed
      await open(u(100), u(3_500, 6));
      await silence();
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await time.increase(60 + 1); // 3 minutes since the arm call
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      // the next call starts a new arm, which opens ARM_DELAY later
      await pm.connect(liq).armFallback(hype.target);
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(BigInt(await time.latest()));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await time.increase(2 * 60);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      // switched off, the arm is gone too
      await pm.setRouteB(hype.target, false);
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(0n);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
    });

    it("ZC-H-02: every keeper price used in the Pool or in Credit is a heartbeat, so the route is closed while the keeper signs", async () => {
      await open(u(100), u(3_500, 6));
      const t0 = await pm.lastKeeperAlive(hype.target);
      await time.increase(3 * 60 + 1);
      await pm.connect(liq).armFallback(hype.target);
      // anybody's keeper-priced call (here a borrow) proves the keeper signs: the armed route closes
      await pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, await kh(), NO_PRICE);
      expect(await pm.lastKeeperAlive(hype.target)).to.be.gt(t0);
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(0n);
      await time.increase(2 * 60);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // Credit does the same when a loan opens
      await time.increase(3 * 60);
      await pm.connect(liq).armFallback(hype.target);
      await credit.connect(bob).createOffer(false, { loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(25), aprBps: 0, duration: 30 * DAY, thresholdBps: 9000, bonusBps: 500 }, ethers.ZeroAddress, (await time.latest()) + 3600, false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE);
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(0n);
    });

    it("a keeper heartbeat keeps the route closed, even while F is pushed away from the keeper price (ZC-M-25: with its own age limit)", async () => {
      await open(u(100), u(3_500, 6));
      await silence();
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await expect(pm.heartbeat(usdc.target, await sign(usdc.target, 1))).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(pm.heartbeat(hype.target, await sign(hype.target, 50, (await time.latest()) - 120))).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
      const forged = { ...(await sign(hype.target, 50)), price: u(49) };
      await expect(pm.heartbeat(hype.target, forged)).to.be.revertedWithCustomError(pm, "BadKeeperSignature");
      // a low keeperMaxAge does not silence the heartbeat: it accepts a signature up to 60 s old
      await expect(pm.setKeeperMaxAge(5)).to.be.revertedWithCustomError(pm, "BadConfig");
      await pm.setKeeperMaxAge(15);
      // F is pushed 14% under the market: a push must not stop the heartbeat (anyone may relay it)
      await hfeed.set(f8(43));
      await pm.connect(liq).heartbeat(hype.target, await sign(hype.target, 50, (await time.latest()) - 40));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // with K at $50 the trigger is max(K, F) = $50: 70%, healthy. F alone can't liquidate
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 50), NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
      // both sources at $42: the liquidation goes ahead as before
      await setHype(42);
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE);
    });

    it("Credit: a level loan is liquidated by its lender with no keeper price on route B, paid at F", async () => {
      await credit.connect(bob).createOffer(false, { loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(25), aprBps: 0, duration: 30 * DAY, thresholdBps: 9000, bonusBps: 500 }, ethers.ZeroAddress, (await time.latest()) + 3600, false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE); // 80% at $50
      await setHype(45);
      await beat(45);
      await setHype(43); // 93%
      await expect(credit.connect(lender).liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await silence();
      await hfeed.set(f8(43)); // an answer given since the arm
      await expect(credit.connect(liq).liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NotLender");
      const l0 = await hype.balanceOf(lender.address);
      await expect(credit.connect(lender).liquidate(1, NO_PRICE, NO_PRICE)).to.emit(credit, "LoanLiquidated");
      // 1,050 USD owed in collateral, counted at F, $43
      expect((await hype.balanceOf(lender.address)) - l0).to.be.closeTo(u(1050 / 43), u(0.01));
    });

    it("the route is only for tokens that are not pegged", async () => {
      await time.increase(3 * 60 + 1);
      await expect(pm.armFallback(usdc.target)).to.be.revertedWithCustomError(pm, "BadConfig");
      expect(await pm.fallbackAllowed(usdc.target)).to.equal(false);
    });
  });

  describe("C-15: an optional feed as depeg breaker for USDC that never stops liquidations", () => {
    let feed;
    beforeEach(async () => {
      feed = await (await ethers.getContractFactory("MockFeed")).deploy(8, 10n ** 8n);
      await pm.configurePegged(usdc.target, 6, 200, feed.target, 7 * 3600);
    });

    it("borrowing stops past the band or on a stale feed, liquidations go on at $1", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const args = async () => [hype.target, u(3_500, 6), bob.address, await kh(), NO_PRICE];
      await feed.set(97n * 10n ** 6n); // $0.97, 3% off
      await expect(pool.connect(bob).borrow(...(await args()))).to.be.revertedWithCustomError(pm, "Depegged");
      await feed.setAt(10n ** 8n, (await time.latest()) - 8 * 3600); // $1, but the answer is 8 hours old
      await expect(pool.connect(bob).borrow(...(await args()))).to.be.revertedWithCustomError(pm, "StaleFeed");
      await feed.set(995n * 10n ** 5n); // $0.995
      await pool.connect(bob).borrow(...(await args()));
      await feed.set(90n * 10n ** 6n); // a depeg: liquidations go on
      // F is in USDC now: $38 / 0.90 = 42.2 USDC, K says $38: triggered at 42.2, 82.9%
      await setHype(38);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    it("a feed is checked when it is set", async () => {
      await expect(pm.configurePegged(usdc.target, 6, 200, feed.target, 60)).to.be.revertedWithCustomError(pm, "BadConfig"); // max age too short
      await expect(pm.configurePegged(usdc.target, 6, 200, ethers.ZeroAddress, 3600)).to.be.revertedWithCustomError(pm, "BadConfig");
      await feed.set(0);
      await expect(pm.configurePegged(usdc.target, 6, 200, feed.target, 7 * 3600)).to.be.revertedWithCustomError(pm, "BadConfig");
    });
  });

  describe("N-01: a level loan opens at least 5 points under its level", () => {
    const offer = async (collHype) =>
      credit.connect(bob).createOffer(false, { loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(collHype), aprBps: 0, duration: 30 * DAY, thresholdBps: 9000, bonusBps: 500 }, ethers.ZeroAddress, (await time.latest()) + 3600, false);
    it("a level at or under the margin is refused when the offer is made", async () => {
      await credit.setThresholdToken(hype.target, 9000);
      await expect(credit.connect(bob).createOffer(false, { loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(100), aprBps: 0, duration: 30 * DAY, thresholdBps: 500, bonusBps: 500 }, ethers.ZeroAddress, (await time.latest()) + 3600, false)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
    });

    it("86% under a 90% level is refused, 84% opens", async () => {
      expect(await credit.OPEN_MARGIN_BPS()).to.equal(500n);
      await offer(23.26); // $1,163: 86%
      await expect(credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE)).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
      await offer(23.81); // $1,190.50: 84%
      await expect(credit.connect(lender).take(2, u(1_000, 6), await kh(), NO_PRICE)).to.emit(credit, "LoanOpened");
    });
  });

  describe("C-01 (contract side): the owner can't re-price collateral to $1 or tighten open loans at once", () => {
    it("a pegged token is refused as collateral in every risk price", async () => {
      await open(u(100), u(3_500, 6));
      // a listed collateral can't be re-listed as pegged in one step (ZC-L-21); the owner disables it first
      await expect(pm.configurePegged(hype.target, 18, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
      await pm.disableToken(hype.target);
      await pm.configurePegged(hype.target, 18, 100, ethers.ZeroAddress, 0);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(pm.getRiskPrices(hype.target, usdc.target, NO_PRICE, NO_PRICE, false)).to.be.revertedWithCustomError(pm, "BadConfig");
      // the borrower can still repay and leave
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      await pool.connect(bob).withdrawCollateral(hype.target, u(100), bob.address, NO_PRICE, NO_PRICE);
    });

    it("a pegged token can't become a Pool market or a Credit level-loan collateral", async () => {
      await expect(pool.setMarket(usdc.target, 7500, 8000, 7000, 8500, 500, 1n)).to.be.revertedWithCustomError(pool, "BadToken"); // the asset
      await pm.disableToken(mon.target);
      await pm.configurePegged(mon.target, 18, 100, ethers.ZeroAddress, 0);
      await expect(pool.setMarket(mon.target, 7500, 8000, 7000, 8500, 500, 1n)).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(credit.setThresholdToken(mon.target, 8000)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
    });

    it("liqLtv and backstopLtv can't be lowered while the market has debt; raising them or an empty market is fine", async () => {
      await open(u(100), u(3_500, 6));
      await expect(pool.setMarket(hype.target, 7000, 7500, 6500, 8500, 500, u(1_000_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.setMarket(hype.target, 7500, 8000, 7000, 8400, 500, u(1_000_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
      await pool.setMarket(hype.target, 7500, 8200, 7000, 8600, 500, u(1_000_000, 6));
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      await pool.setMarket(hype.target, 7000, 7500, 6500, 8500, 500, u(1_000_000, 6));
    });
  });

  describe("N-04: ownership can't be renounced", () => {
    it("renounceOwnership reverts on all four contracts; a two-step transfer still works", async () => {
      for (const c of [pm, pool, credit, otc]) {
        await expect(c.renounceOwnership()).to.be.revertedWithCustomError(c, "NoRenounce");
        expect(await c.owner()).to.equal(owner.address);
      }
      await pool.transferOwnership(lp.address);
      await pool.connect(lp).acceptOwnership();
      expect(await pool.owner()).to.equal(lp.address);
    });
  });
});
