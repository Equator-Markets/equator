// Audit 3, fix plan v7: the tests the plan adds for route B's arm (M-12 across chain stops, the reviewer's timeline,
// force-included calls, the arm's renewal and lapse, a late heartbeat), the three switches, F and the USD token,
// and the interface and size checks. The M-10 pay tests (K at 1.03 / 1.05 x F, K 5% / 10% under F) sit in
// EquatorCredit.test.js, and L-02 in EquatorPool.test.js and EquatorCredit.test.js.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const MIN = 60;

describe("Audit 3 v7: route B, switches and F", () => {
  let pm, pool, credit, hype, kntq, usdc, hfeed, kfeed, ufeed, owner, lp, bob, liq, watcher, keeper, feeTo;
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
  const kh = () => sign(hype.target, hypeUsd);
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: hfeed.target, feedMaxAge: 22_200, ...o });
  /** Route B liquidation of bob's WHYPE position, no keeper price. */
  const NO = () => pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE);
  const arm = () => pm.connect(watcher).armFallback(hype.target);
  /** Mine nothing for `s` seconds: the next block is `s` later (a chain stop). */
  const stop = (s) => time.increase(s);

  beforeEach(async () => {
    [owner, lp, bob, liq, watcher, keeper, feeTo] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    const Feed = await ethers.getContractFactory("MockFeed");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    kntq = await T.deploy("Kinetiq", "KNTQ", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await Feed.deploy(8, f8(68));
    kfeed = await Feed.deploy(8, f8(0.5));
    ufeed = await Feed.deploy(8, f8(1));
    hypeUsd = 68;

    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg());
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);
    await pm.configureToken(kntq.target, cfg({ maxDeviationBps: 300, feed: kfeed.target }));

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMarket(kntq.target, 6000, 7000, 5500, 8000, 1000, u(1_000_000, 6));
    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);

    for (const s of [lp, bob, liq]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await hype.mint(s.address, u(1_000_000));
      await kntq.mint(s.address, u(10_000_000));
      for (const t of [usdc, hype, kntq]) await t.connect(s).approve(pool.target, ethers.MaxUint256);
    }
    await pool.connect(lp).deposit(u(200_000, 6), lp.address);
    await pool.reallocate(hype.target, kntq.target, u(50_000, 6));
    // 100 WHYPE for 5,090 USDC: 74.9% at $68; liquidatable under $63.63, healthy at $66
    await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
    await pool.connect(bob).borrow(hype.target, u(5_090, 6), bob.address, await kh(), NO_PRICE);
  });

  describe("route B's arm across chain stops (M-12)", () => {
    /** The keeper stopped; the watcher armed and keeps calling every minute; RedStone pushed $63 after the arm. */
    const openRoute = async () => {
      await stop(3 * MIN + 1);
      await arm();
      await stop(MIN);
      await arm();
      await hfeed.set(f8(63));
      await stop(MIN);
      await arm();
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
    };

    it("a 30 second stop: the route stays open on the restart block and the answer from before it still prices it (documented)", async () => {
      await openRoute();
      await stop(30);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("a 2 minute stop: the route stays open on the restart block, but the answer from before the stop is too old to price it (fix review ZC-M-36)", async () => {
      await openRoute();
      await stop(2 * MIN);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      // the $63 answer is 3 minutes old, past ROUTE_B_MAX_AGE (2 minutes): the route waits for the next push
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await hfeed.set(f8(63));
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("fix review ZC-M-36: an answer prices the route for 2 minutes after its push: at 120 s it does", async () => {
      await openRoute();
      const [, , , at] = await hfeed.latestRoundData();
      await time.setNextBlockTimestamp(Number(at) + 120);
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("fix review ZC-M-36: past 120 s the same answer prices nothing, also when the market rebounded and RedStone did not push", async () => {
      await openRoute();
      const [, , , at] = await hfeed.latestRoundData();
      await time.increaseTo(Number(at) + 121);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
    });

    for (const minutes of [5, 60]) {
      it(`a ${minutes} minute stop: the restart block refuses, ARM_DELAY runs again, and only an answer dated after the new arm prices it`, async () => {
        await openRoute();
        await stop(minutes * MIN);
        expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
        await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
        await arm(); // the watcher's first call after the restart starts a new arm
        const armedAt = await pm.fallbackArmedAt(hype.target);
        expect(armedAt).to.equal(BigInt(await time.latest()));
        await stop(2 * MIN);
        expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
        // the $63 answer is from before the new arm
        await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
        await hfeed.set(f8(63));
        await expect(NO()).to.emit(pool, "Liquidated");
      });
    }

    it("The reviewer's timeline: keeper stops at $68, push at $63.24, arm at 3:00, a 7 minute stop, restart at $66: no liquidation at $63.24", async () => {
      await pm.heartbeat(hype.target, await kh()); // 0:00, $68
      await stop(3 * MIN + 1);
      await arm(); // 3:01, the first moment the silence allows
      await stop(MIN);
      await arm(); // 4:00
      await hfeed.set(f8(63.24)); // 4:01, after the arm: counted on the old arm
      await stop(MIN);
      await arm(); // 5:01
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await stop(7 * MIN); // the chain stops for 7 minutes; the market is back at $66 when it restarts
      // the liquidation in the restart block, at the last answer before the stop: refused
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await arm();
      await hfeed.set(f8(66)); // RedStone's first push after the restart
      await stop(2 * MIN);
      await expect(NO()).to.be.revertedWithCustomError(pool, "Healthy"); // 77.1% at $66
    });

    it("two force-included calls in a sequencer outage: an arm 3 minutes after the last heartbeat, a liquidation 2 minutes later, refused", async () => {
      await pm.heartbeat(hype.target, await kh());
      await hfeed.set(f8(63)); // the last push before the outage
      await stop(3 * MIN + 1);
      await arm();
      await stop(2 * MIN);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources"); // no answer dated after the arm
    });

    it("a restart where no heartbeat lands for 2 minutes: the route opens only after ARM_DELAY and a push after the new arm", async () => {
      await hfeed.set(f8(63));
      await stop(60 * MIN); // a long stop; the keeper is up but its first heartbeat is late
      await arm();
      await stop(MIN);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources"); // the delay runs
      await stop(MIN);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources"); // the delay ran, no new push
      await hfeed.set(f8(63));
      await expect(NO()).to.emit(pool, "Liquidated");
    });
  });

  describe("the arm's renewal and lapse", () => {
    it("armFallback every minute keeps the arm; a 4 minute gap restarts it", async () => {
      await stop(3 * MIN + 1);
      await arm();
      const first = await pm.fallbackArmedAt(hype.target);
      for (let i = 0; i < 5; i++) {
        await stop(MIN);
        await arm();
        expect(await pm.fallbackArmedAt(hype.target)).to.equal(first);
      }
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await stop(4 * MIN);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await arm();
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(BigInt(await time.latest()));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await stop(2 * MIN);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
    });

    it("a heartbeat 10 s after a watcher call, on a 40 s old signature: the next call goes through about 150 s later, as a new arm", async () => {
      await stop(3 * MIN + 1);
      await arm();
      const call = await time.latest();
      await time.setNextBlockTimestamp(call + 10);
      await pm.heartbeat(hype.target, await sign(hype.target, 68, call - 30)); // 40 s old when it lands
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(0n);
      expect(await pm.lastArmCall(hype.target)).to.equal(0n);
      // the keeper stops again; its silence counts from the signature, call - 30
      await time.setNextBlockTimestamp(call + 150);
      await expect(arm()).to.be.revertedWithCustomError(pm, "BadConfig");
      await time.setNextBlockTimestamp(call + 151);
      await arm();
      expect(await pm.fallbackArmedAt(hype.target)).to.equal(BigInt(call + 151));
      await time.setNextBlockTimestamp(call + 151 + 2 * MIN - 1);
      await hfeed.set(f8(63));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await time.setNextBlockTimestamp(call + 151 + 2 * MIN);
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("the keeper is stopped and the watcher arms: a WHYPE liquidation at F about 5 minutes after the last heartbeat, once RedStone pushed after the arm", async () => {
      await pm.heartbeat(hype.target, await kh());
      const last = await time.latest();
      await time.setNextBlockTimestamp(last + 3 * MIN + 1);
      await arm();
      await time.setNextBlockTimestamp(last + 4 * MIN);
      await hfeed.set(f8(63));
      await time.setNextBlockTimestamp(last + 5 * MIN + 1);
      await expect(NO()).to.emit(pool, "Liquidated");
    });
  });

  describe("the three switches and F", () => {
    it("F frozen during a fall, the Safe turns F off: WHYPE liquidates at K, and opens are refused", async () => {
      await stop(5 * MIN); // F stuck at $68 while the market falls 2% a minute
      hypeUsd = 60;
      // K alone can't liquidate while F holds the trigger at $68
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
      await expect(pm.connect(bob).setFeedOff(hype.target, true)).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
      await pm.setFeedOff(hype.target, true);
      expect(await pm.feedPrice(hype.target)).to.equal(0n);
      await expect(pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    it("a re-configuration with a new feedMaxAge keeps all three switches; with feed off, route B stays closed", async () => {
      await pm.setFeedOff(hype.target, true);
      await pm.configureToken(hype.target, cfg({ feedMaxAge: 7_200 }));
      expect((await pm.config(hype.target)).feedMaxAge).to.equal(7_200n);
      expect(await pm.routeB(hype.target)).to.equal(true);
      expect(await pm.keeperAlone(hype.target)).to.equal(true);
      expect(await pm.feedOff(hype.target)).to.equal(true);
      // a token with its switches off keeps them off
      await pm.configureToken(kntq.target, cfg({ maxDeviationBps: 300, feed: kfeed.target, feedMaxAge: 7_200 }));
      expect(await pm.routeB(kntq.target)).to.equal(false);
      expect(await pm.keeperAlone(kntq.target)).to.equal(false);
      // route B: armed and open, a fresh answer, but F is off
      await stop(3 * MIN + 1);
      await arm();
      await stop(2 * MIN);
      await hfeed.set(f8(60));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await expect(NO()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await pm.setFeedOff(hype.target, false);
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("KNTQ: route B refused by its switch; in a RedStone outage it waits, and with K alone on it liquidates at K; its route stays refused when F returns", async () => {
      await pool.connect(bob).supplyCollateral(kntq.target, u(10_000), bob.address);
      await pool.connect(bob).borrow(kntq.target, u(2_900, 6), bob.address, await sign(kntq.target, 0.5), NO_PRICE); // 58%
      const KL = (k) => pool.connect(liq).liquidate(kntq.target, bob.address, ethers.MaxUint256, k, NO_PRICE);
      await stop(3 * MIN + 1);
      await expect(pm.armFallback(kntq.target)).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(KL(NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // the outage: KNTQ's feed fails, K says $0.40 (72.5%)
      await kfeed.setBroken(true);
      await expect(KL(await sign(kntq.target, 0.4))).to.be.revertedWithCustomError(pm, "StaleFeed");
      await pm.setKeeperAlone(kntq.target, true);
      await expect(KL(await sign(kntq.target, 0.4))).to.emit(pool, "Liquidated");
      await kfeed.setBroken(false);
      await kfeed.set(f8(0.4));
      await expect(pm.armFallback(kntq.target)).to.be.revertedWithCustomError(pm, "BadConfig");
    });

    it("F invalid: WHYPE liquidates at K, KNTQ liquidations and all opens wait", async () => {
      await pool.connect(bob).supplyCollateral(kntq.target, u(10_000), bob.address);
      await pool.connect(bob).borrow(kntq.target, u(2_900, 6), bob.address, await sign(kntq.target, 0.5), NO_PRICE);
      await ufeed.setBroken(true); // no USD answer: no F for any token
      expect(await pm.feedPrice(hype.target)).to.equal(0n);
      expect(await pm.feedPrice(kntq.target)).to.equal(0n);
      hypeUsd = 60;
      await expect(pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, await kh(), NO_PRICE)).to.be.reverted;
      await expect(pool.connect(liq).liquidate(kntq.target, bob.address, ethers.MaxUint256, await sign(kntq.target, 0.4), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    it("a collateral withdrawal with debt is refused while F is invalid; a repay and a withdrawal after a full repay work", async () => {
      await hfeed.setBroken(true);
      await expect(pool.connect(bob).withdrawCollateral(hype.target, u(1), bob.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
      await pool.connect(bob).withdrawCollateral(hype.target, u(100), bob.address, NO_PRICE, NO_PRICE);
    });
  });

  describe("the USD token", () => {
    it("route B with a fresh WHYPE answer and a 4 h old USDC answer liquidates", async () => {
      await ufeed.setAt(f8(1), (await time.latest()) - 4 * 3600);
      await stop(3 * MIN + 1);
      await arm();
      await stop(2 * MIN);
      await hfeed.set(f8(63));
      await expect(NO()).to.emit(pool, "Liquidated");
    });

    it("USDC 4 h old, 15 minutes late, missing, and at $0.95", async () => {
      const k = await kh();
      // 4 h old and a push 15 minutes late: still inside feedMaxAge, opens go on
      await ufeed.setAt(f8(1), (await time.latest()) - 4 * 3600 - 15 * MIN);
      expect(await pm.feedPrice(hype.target)).to.equal(u(68));
      await pm.getRiskPrices(hype.target, usdc.target, k, NO_PRICE, false);
      // missing: F is invalid
      await ufeed.setBroken(true);
      expect(await pm.feedPrice(hype.target)).to.equal(0n);
      await ufeed.setBroken(false);
      // at $0.95: F is in USDC, so WHYPE's F rises to 68 / 0.95; opens against USDC stop on its depeg band
      await ufeed.set(f8(0.95));
      expect(await pm.feedPrice(hype.target)).to.equal((u(68) * 10n ** 18n) / u(0.95));
      await expect(pm.getRiskPrices(hype.target, usdc.target, await kh(), NO_PRICE, false)).to.be.revertedWithCustomError(pm, "Depegged");
      const [, pb] = await pm.getLiquidationPrices(hype.target, usdc.target, await kh(), NO_PRICE);
      expect(pb).to.equal(u(1)); // liquidations read USDC at $1
    });

    it("setMarket refuses a token whose feed answers zero at its first listing, and updates a listed market while F is invalid", async () => {
      const x = await (await ethers.getContractFactory("MockERC20")).deploy("X", "X", 18);
      const xf = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(2));
      await pm.configureToken(x.target, cfg({ feed: xf.target }));
      await xf.set(0);
      await expect(pool.setMarket(x.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
      await xf.set(f8(2));
      await pool.setMarket(x.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6));
      await xf.set(0);
      await pool.setMarket(x.target, 7500, 8000, 7000, 8500, 600, u(2_000, 6));
      expect((await pool.markets(x.target)).bonusBps).to.equal(600n);
    });
  });

  describe("interface and size", () => {
    it("the pay floor is the fixed 5% constant; the pool, band and flag functions are gone", async () => {
      expect(await pm.PAY_FLOOR_BPS()).to.equal(500n);
      expect(await pm.KEEPER_SILENCE()).to.equal(180n);
      expect(await pm.ARM_DELAY()).to.equal(120n);
      expect(await pm.ROUTE_B_MAX_AGE()).to.equal(120n);
      for (const f of ["setLiqBand", "liqBandBps", "twapPrice", "setMarketLeads", "marketLeads", "setFallbackMinLiquidity", "setQuoteVia", "needsKeeper"]) {
        expect(pm.interface.getFunction(f), f).to.equal(null);
      }
      expect(pool.interface.getFunction("flag")).to.equal(null);
    });

    it("all four contracts are under 24,576 bytes", async () => {
      for (const name of ["PriceModule", "EquatorPool", "EquatorCredit", "EquatorOTC"]) {
        const art = await artifacts.readArtifact(name);
        const size = (art.deployedBytecode.length - 2) / 2;
        expect(size, name).to.be.lte(24_576);
      }
    });
  });
});
