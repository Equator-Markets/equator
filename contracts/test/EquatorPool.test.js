const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const YEAR = 365 * 86400;
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals

describe("EquatorPool", () => {
  let pool, pm, hype, kntq, usdc, usdt, hfeed, kfeed, ufeed, owner, lp, lp2, bob, liq, keeper, feeTo, backstopTo;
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
  // both price sources for HYPE move together: keeper mark K and RedStone answer F
  const setHype = async (usd) => {
    hypeUsd = usd;
    await hfeed.set(f8(usd));
  };
  const px = async (coll = hype, usd) => [await sign(coll.target, usd ?? (coll === hype ? hypeUsd : 2)), await sign(usdc.target, 1)];

  beforeEach(async () => {
    [owner, lp, lp2, bob, liq, keeper, feeTo, backstopTo] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    kntq = await T.deploy("Kinetiq", "KNTQ", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    usdt = await T.deploy("Tether", "USDT", 6);
    const F = await ethers.getContractFactory("MockFeed");
    hfeed = await F.deploy(8, f8(50));
    kfeed = await F.deploy(8, f8(2));
    ufeed = await F.deploy(8, f8(1));
    hypeUsd = 50;

    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 100, feed: ethers.ZeroAddress, feedMaxAge: 22_200, ...o });
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target }));
    await pm.configureToken(kntq.target, cfg({ feed: kfeed.target }));
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    // WHYPE: route B and "K alone" on. KNTQ: both off (plan v7, change 2)
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setKeeper(keeper.address, backstopTo.address);
    // HYPE: 75% max, 80% liquidation, back to 70%, keeper backstop at 85%, 5% bonus. KNTQ: 60/65/55/75, 5%.
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMarket(kntq.target, 6000, 6500, 5500, 7500, 500, u(20_000, 6));

    for (const s of [lp, lp2, bob, liq, keeper]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await usdc.connect(s).approve(pool.target, ethers.MaxUint256);
      for (const t of [hype, kntq]) {
        await t.mint(s.address, u(1_000_000));
        await t.connect(s).approve(pool.target, ethers.MaxUint256);
      }
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  const openLoan = async (collAmt = u(100), borrowAmt = u(3500, 6), coll = hype) => {
    await pool.connect(bob).supplyCollateral(coll.target, collAmt, bob.address);
    const [kc, kl] = await px(coll);
    await pool.connect(bob).borrow(coll.target, borrowAmt, bob.address, kc, kl);
  };

  describe("vault", () => {
    it("deposits, earns interest, keeps 10% as reserve split fees / safety", async () => {
      await openLoan(u(1000), u(30_000, 6)); // ~30% of the HYPE market's allocation
      const util = await pool.utilisationBps(hype.target);
      const before = await pool.convertToAssets(u(1, 12));
      await time.increase(YEAR);
      await pool.accrueAll();
      const debt = await pool.totalDebt();
      const interest = debt - u(30_000, 6);
      // HYPE market util on a 0→8% curve up to 90% (linear accrual over one year)
      const expected = (u(30_000, 6) * 8n * util) / (100n * 9000n);
      expect(interest).to.be.closeTo(expected, u(5, 6));
      const fees = await pool.protocolFees();
      const safety = await pool.safetyFund();
      expect(fees + safety).to.be.closeTo(interest / 10n, 2n);
      expect(fees).to.be.closeTo(safety, 2n);
      // LP gets the other 90%
      const after = await pool.convertToAssets(u(1, 12));
      expect(after).to.be.gt(before);
      expect(await pool.totalAssets()).to.be.closeTo(u(100_000, 6) + (interest * 9n) / 10n, 2n);
    });

    it("withdrawals are limited to idle cash", async () => {
      await openLoan(u(2000), u(70_000, 6));
      expect(await pool.maxWithdraw(lp.address)).to.be.closeTo(u(30_000, 6), 100n);
      await expect(pool.connect(lp).withdraw(u(30_001, 6), lp.address, lp.address)).to.be.reverted;
      await pool.connect(lp).withdraw(u(29_999, 6), lp.address, lp.address);
    });

    it("rate curve: kink at 90%", async () => {
      expect(await pool.rateAt(0)).to.equal(0n);
      expect(await pool.rateAt(9000)).to.equal(u(0.08, 27));
      expect(await pool.rateAt(10000)).to.equal(u(1, 27));
      expect(await pool.rateAt(9500)).to.equal(u(0.54, 27));
    });

    it("claimFees pays the fee recipient", async () => {
      await openLoan(u(2000), u(50_000, 6));
      await time.increase(YEAR);
      await pool.claimFees();
      expect(await usdc.balanceOf(feeTo.address)).to.be.gt(0n);
      expect(await pool.protocolFees()).to.equal(0n);
    });
  });

  describe("borrowing", () => {
    it("borrows up to 75% LTV, not beyond", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address); // $5,000
      let [kc, kl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(3755, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(bob).borrow(hype.target, u(3745, 6), bob.address, kc, kl);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(u(3745, 6));
    });

    it("respects the market cap and available cash", async () => {
      await pool.connect(bob).supplyCollateral(kntq.target, u(100_000), bob.address); // $200k at $2
      // move enough of the vault into the KNTQ market to fill its 20k cap
      await pool.reallocate(hype.target, kntq.target, u(20_000, 6) - (await pool.marketAllocated(kntq.target)));
      const [kc, kl] = await px(kntq);
      await expect(pool.connect(bob).borrow(kntq.target, u(20_001, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "CapExceeded");
      await pool.connect(bob).borrow(kntq.target, u(20_000, 6), bob.address, kc, kl);
      await pool.connect(bob).supplyCollateral(hype.target, u(10_000), bob.address);
      const [hc, hl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(80_001, 6), bob.address, hc, hl)).to.be.revertedWithCustomError(pool, "NoLiquidity");
    });

    it("withdraw collateral keeps the loan within max LTV", async () => {
      await openLoan(u(100), u(3000, 6));
      const [kc, kl] = await px();
      await expect(pool.connect(bob).withdrawCollateral(hype.target, u(21), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(bob).withdrawCollateral(hype.target, u(19), bob.address, kc, kl);
    });

    it("repay in full needs no price and frees collateral", async () => {
      await openLoan();
      await time.increase(30 * 86400);
      const owed = await pool.debtOf(hype.target, bob.address);
      expect(owed).to.be.gt(u(3500, 6));
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
      expect(await pool.totalDebt()).to.equal(0n);
      const none = { price: 0, timestamp: 0, signature: "0x" };
      await pool.connect(bob).withdrawCollateral(hype.target, u(100), bob.address, none, none);
    });

    it("F invalid blocks the borrow and a withdrawal with debt; repay and a full exit still work", async () => {
      await openLoan();
      await time.increase(22_201); // HYPE's answer is past feedMaxAge
      const [kc, kl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(1, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await expect(pool.connect(bob).withdrawCollateral(hype.target, u(1), bob.address, kc, kl)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      const none = { price: 0, timestamp: 0, signature: "0x" };
      await pool.connect(bob).withdrawCollateral(hype.target, u(100), bob.address, none, none);
    });

    it("a borrow is valued at the lower of K and F", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await hfeed.set(f8(48)); // F under K: 75% of $4,800 = $3,600
      const kl = await sign(usdc.target, 1);
      await expect(pool.connect(bob).borrow(hype.target, u(3601, 6), bob.address, await sign(hype.target, 50), kl)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(bob).borrow(hype.target, u(3599, 6), bob.address, await sign(hype.target, 50), kl);
    });

    it("pause blocks borrowing but not repay", async () => {
      await openLoan();
      await pool.pause();
      const [kc, kl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(1, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "EnforcedPause");
      await expect(pool.connect(lp2).deposit(u(1, 6), lp2.address)).to.be.reverted;
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
    });
  });

  describe("liquidation", () => {
    const none = { price: 0, timestamp: 0, signature: "0x" };
    const ltv = async () => {
      const [kc] = await px();
      const d = await pool.debtOf(hype.target, bob.address);
      const c = (await pool.positions(hype.target, bob.address)).collateral;
      return Number((d * 10n ** 12n * 10000n) / ((c * kc.price) / 10n ** 18n)) / 100;
    };

    it("healthy loans can't be liquidated", async () => {
      await openLoan();
      const [kc, kl] = await px();
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.be.revertedWithCustomError(pool, "Healthy");
    });

    it("partial liquidation at 80% brings the loan back to ~70% with the market's 5% bonus", async () => {
      await openLoan(); // 3,500 / 5,000 = 70%
      await setHype(43.5); // 3500 / 4350 = 80.5%
      const [kc, kl] = await px();
      const h0 = await hype.balanceOf(liq.address);
      const u0 = await usdc.balanceOf(liq.address);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl))
        .to.emit(pool, "Liquidated")
        .withArgs(hype.target, bob.address, liq.address, (v) => v > 0n, (v) => v > 0n, 500n, false);
      const repaid = u0 - (await usdc.balanceOf(liq.address));
      const seized = (await hype.balanceOf(liq.address)) - h0;
      expect((seized * 435n) / 10n / 10n ** 12n).to.be.closeTo((repaid * 105n) / 100n, u(0.01, 6));
      expect(await ltv()).to.be.closeTo(70, 0.05);
      // r = (D - T C) / (1 - T (1 + b)) = (3500 - 0.7 * 4350) / (1 - 0.735) ≈ 1,717 USDC; borrower keeps the rest
      expect(repaid).to.be.closeTo(u(1717, 6), u(1, 6));
    });

    it("audit 3 L-06, L-07: the bonus is a per-market setting, 5% to 10%, and does not grow with time", async () => {
      await expect(pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 499, u(1_000_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 1001, u(1_000_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
      await openLoan();
      await setHype(43.5);
      await time.increase(600);
      // the owner can change it while debt is open (README trust model)
      await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 600, u(1_000_000, 6));
      expect(await pool.bonusBps(hype.target)).to.equal(600n);
      await time.increase(600);
      const [kc, kl] = await px();
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl))
        .to.emit(pool, "Liquidated")
        .withArgs(hype.target, bob.address, liq.address, (v) => v > 0n, (v) => v > 0n, 600n, false);
      expect(pool.interface.getFunction("flag")).to.equal(null);
    });

    it("keeper backstop: only past backstopLtv, whatever the time, with the keeper's own USDC", async () => {
      await pool.connect(keeper).fundSafety(u(10_000, 6));
      const kUsdc0 = await usdc.balanceOf(keeper.address);
      const kHype0 = await hype.balanceOf(keeper.address);
      await openLoan();
      await setHype(43.5); // 80.5%: under the 85% backstop level
      let [kc, kl] = await px();
      await expect(pool.connect(liq).backstopLiquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.be.revertedWithCustomError(pool, "NotKeeper");
      await expect(pool.connect(keeper).backstopLiquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.be.revertedWithCustomError(pool, "BackstopTooEarly");
      await time.increase(600);
      [kc, kl] = await px();
      await expect(pool.connect(keeper).backstopLiquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.be.revertedWithCustomError(pool, "BackstopTooEarly");
      await setHype(40.5); // 86.4%
      [kc, kl] = await px();
      const assets0 = await pool.totalAssets();
      await pool.connect(keeper).backstopLiquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl);
      expect(await hype.balanceOf(keeper.address)).to.equal(kHype0); // the collateral goes to backstopReceiver
      expect(await hype.balanceOf(backstopTo.address)).to.be.gt(0n);
      expect(await usdc.balanceOf(keeper.address)).to.be.lt(kUsdc0);
      expect(await pool.safetyFund()).to.be.gte(u(10_000, 6));
      expect(await ltv()).to.be.closeTo(70, 0.1);
      expect(await pool.totalAssets()).to.be.closeTo(assets0, u(0.01, 6));
    });

    it("price gap below 100%: everything seized, safety fund covers bad debt first", async () => {
      await pool.connect(keeper).fundSafety(u(500, 6));
      await openLoan();
      await setHype(30); // collateral $3,000 vs $3,500 debt
      const [kc, kl] = await px();
      const assets0 = await pool.totalAssets();
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.emit(pool, "BadDebt");
      const p = await pool.positions(hype.target, bob.address);
      expect(p.collateral).to.equal(0n);
      expect(p.debtScaled).to.equal(0n);
      expect(await pool.safetyFund()).to.equal(0n);
      // C-06: the bonus drops to MIN_BONUS_BPS (2%): repaid 3000/1.02 = 2941.18; gap 558.82; safety 500; LPs ~58.82
      const loss = assets0 - (await pool.totalAssets());
      expect(loss).to.be.closeTo(u(58.82, 6), u(0.5, 6));
    });

    it("audit 3: triggered at max(K, F): neither source liquidates alone", async () => {
      await openLoan(); // due under $43.75
      const kl = await sign(usdc.target, 1);
      // K under the level, F not: healthy
      await hfeed.set(f8(44));
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 40), kl)).to.be.revertedWithCustomError(pool, "Healthy");
      // F under the level, K not: healthy
      await hfeed.set(f8(40));
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 44), kl)).to.be.revertedWithCustomError(pool, "Healthy");
      // both under: liquidated, and the Pool seizes at the higher one (it keeps one price)
      await hfeed.set(f8(43.6));
      const u0 = await usdc.balanceOf(liq.address);
      const h0 = await hype.balanceOf(liq.address);
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 43), kl);
      const repaid = u0 - (await usdc.balanceOf(liq.address));
      const seized = (await hype.balanceOf(liq.address)) - h0;
      expect((seized * 436n) / 10n / 10n ** 12n).to.be.closeTo((repaid * 105n) / 100n, u(0.01, 6));
    });

    it("audit 3: while F is invalid WHYPE liquidates at K alone; KNTQ waits unless its \"K alone\" is on", async () => {
      await openLoan();
      await pool.reallocate(hype.target, kntq.target, u(20_000, 6) - (await pool.marketAllocated(kntq.target)));
      await pool.connect(lp2).supplyCollateral(kntq.target, u(10_000), lp2.address); // $20,000
      await pool.connect(lp2).borrow(kntq.target, u(11_000, 6), lp2.address, ...(await px(kntq)));
      await time.increase(22_201); // both answers are past feedMaxAge
      const kl = await sign(usdc.target, 1);
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 43.5), kl);
      await expect(pool.connect(liq).liquidate(kntq.target, lp2.address, ethers.MaxUint256, await sign(kntq.target, 1.6), kl)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await pm.setKeeperAlone(kntq.target, true);
      await pool.connect(liq).liquidate(kntq.target, lp2.address, ethers.MaxUint256, await sign(kntq.target, 1.6), kl);
    });

    it("audit 3 M-27: \"feed off\" makes F invalid for the token, so a stuck F no longer holds liquidations", async () => {
      await openLoan();
      await hfeed.set(f8(50)); // the relayers are stuck at $50 while the market falls
      const kl = await sign(usdc.target, 1);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 43), kl)).to.be.revertedWithCustomError(pool, "Healthy");
      await pm.setFeedOff(hype.target, true);
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await sign(hype.target, 43), kl);
      await expect(pool.connect(bob).borrow(hype.target, 1n, bob.address, await sign(hype.target, 43), kl)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await expect(pm.connect(bob).setFeedOff(hype.target, false)).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
    });

    it("audit 3 route B: with the keeper silent, WHYPE liquidates at F after the arm, with no keeper price", async () => {
      await openLoan();
      await expect(pm.armFallback(hype.target)).to.be.revertedWithCustomError(pm, "BadConfig"); // keeper alive
      await time.increase(181);
      await pm.armFallback(hype.target);
      await setHype(43.5); // RedStone pushes after the arm
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, none, none)).to.be.revertedWithCustomError(pm, "NotEnoughSources"); // ARM_DELAY
      await time.increase(120);
      await pm.armFallback(hype.target); // the watcher keeps the arm alive
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, none, none)).to.emit(pool, "Liquidated");
      expect(await pm.fallbackArmedAt(hype.target)).to.be.gt(0n); // no keeper price used: the route stayed armed
      // KNTQ: its route B switch is off
      await expect(pm.armFallback(kntq.target)).to.be.revertedWithCustomError(pm, "BadConfig");
    });

    it("audit 3 M-13: the owner can stop a market's liquidations, and start them again", async () => {
      await openLoan();
      await setHype(43.5);
      await expect(pool.setLiquidationsPaused(hype.target, true)).to.emit(pool, "LiquidationsPausedSet").withArgs(hype.target, true);
      let [kc, kl] = await px();
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl)).to.be.revertedWithCustomError(pool, "LiquidationsPaused");
      await expect(pool.connect(bob).setLiquidationsPaused(hype.target, false)).to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount");
      await pool.setLiquidationsPaused(hype.target, false);
      [kc, kl] = await px();
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl);
    });

    it("C7: a liquidation can't leave dust collateral; the rest of the debt is written off", async () => {
      await openLoan();
      await setHype(20);
      const [kc, kl] = await px();
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl);
      const p = await pool.positions(hype.target, bob.address);
      expect(p.collateral).to.equal(0n);
      expect(p.debtScaled).to.equal(0n);
    });

    it("audit 3 L-02: a liquidation gets 10 s of room against the newest signature used (CK10 past that)", async () => {
      await openLoan();
      await pool.connect(lp2).supplyCollateral(hype.target, u(100), lp2.address);
      await pool.connect(lp2).borrow(hype.target, u(3500, 6), lp2.address, ...(await px()));
      await setHype(43.5);
      const t = await time.latest();
      const old8 = await sign(hype.target, 43.5, t - 8);
      const old12 = await sign(hype.target, 43.5, t - 12);
      const kl = await sign(usdc.target, 1, t);
      await pool.connect(liq).liquidate(hype.target, lp2.address, 1n, await sign(hype.target, 43.5, t), kl);
      await pool.connect(liq).liquidate(hype.target, lp2.address, 1n, old8, await sign(usdc.target, 1, t - 8));
      await expect(pool.connect(liq).liquidate(hype.target, lp2.address, 1n, old12, await sign(usdc.target, 1, t - 12))).to.be.revertedWithCustomError(pool, "OldKeeperPrice");
    });

    it("liquidations work while paused", async () => {
      await openLoan();
      await pool.pause();
      await setHype(43.5);
      const [kc, kl] = await px();
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl);
    });
  });

  describe("audit fixes", () => {
    it("minimum debt: a borrow can't leave less than minDebt open", async () => {
      await pool.setMinDebt(u(10, 6));
      await pool.connect(bob).supplyCollateral(hype.target, u(10), bob.address);
      const [kc, kl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(5, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "BelowMinimum");
      await pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, kc, kl);
    });

    it("C6: a deposit and withdrawal in a row don't drain one market", async () => {
      await pool.reallocate(hype.target, kntq.target, u(20_000, 6) - (await pool.marketAllocated(kntq.target)));
      await openLoan(u(100_000), u(10_000, 6), kntq); // KNTQ 50% used
      const before = await pool.utilisationBps(kntq.target);
      await pool.connect(lp2).deposit(u(10_000, 6), lp2.address);
      await pool.connect(lp2).redeem(await pool.balanceOf(lp2.address), lp2.address, lp2.address);
      expect(await pool.utilisationBps(kntq.target)).to.be.lt(before + 1500n); // was pinned to 100%
    });

    it("C9: a write-off larger than the market's allocation comes out of the rest of the vault", async () => {
      await pool.reallocate(hype.target, kntq.target, u(20_000, 6) - (await pool.marketAllocated(kntq.target)));
      await openLoan(u(40_000), u(20_000, 6), kntq); // 100% used: 100% APR
      await time.increase(365 * 86400);
      await pool.accrueAll();
      expect(await pool.marketDebt(kntq.target)).to.be.gt(await pool.marketAllocated(kntq.target));
      await kfeed.set(f8(0.01));
      await ufeed.set(f8(1));
      const kc = await sign(kntq.target, 0.01);
      const kl = await sign(usdc.target, 1);
      await pool.connect(liq).liquidate(kntq.target, bob.address, ethers.MaxUint256, kc, kl);
      // the share price counts only USDC that exists: cash (less fees and the safety fund) plus what is owed
      const bal = await usdc.balanceOf(pool.target);
      const backing = bal - (await pool.protocolFees()) - (await pool.safetyFund()) + (await pool.totalDebt());
      expect(await pool.totalAssets()).to.be.lte(backing + 2n);
    });

    it("C12: maxWithdraw and maxRedeem leave out the reserve the next accrual books", async () => {
      // 98,000 borrowed from the HYPE market's 98,039: about 2,000 of cash is left in the vault
      await openLoan(u(4000), u(98_000, 6));
      await time.increase(30 * 86400);
      const t = await time.latest();
      const snap = await takeSnapshot();
      const max = await pool.maxWithdraw(lp.address);
      expect(max).to.be.gt(u(500, 6));
      await time.setNextBlockTimestamp(t); // in the second the limit was read
      await pool.connect(lp).withdraw(max, lp.address, lp.address); // used to revert NoLiquidity
      await snap.restore();
      const shares = await pool.maxRedeem(lp.address);
      await time.setNextBlockTimestamp(t);
      await pool.connect(lp).redeem(shares, lp.address, lp.address);
    });

    it("C14: setMarket accrues every market first", async () => {
      await openLoan(u(1000), u(30_000, 6));
      await time.increase(30 * 86400);
      const d0 = await pool.debtOf(hype.target, bob.address);
      await pool.setMarket(kntq.target, 7500, 8000, 7000, 8500, 500, u(20_000, 6));
      expect(await pool.debtOf(hype.target, bob.address)).to.be.gte(d0);
    });
  });

  describe("per-market rates", () => {
    it("deposits fill each market in proportion to its cap room", async () => {
      const h = await pool.marketAllocated(hype.target);
      const k = await pool.marketAllocated(kntq.target);
      expect(h + k).to.equal(u(100_000, 6));
      expect(k).to.be.closeTo((u(100_000, 6) * 20n) / 1020n, 2n); // 1M vs 20k caps
      expect(await pool.idle()).to.equal(0n);
    });

    it("each market has its own utilisation and rate", async () => {
      await pool.reallocate(hype.target, kntq.target, u(20_000, 6) - (await pool.marketAllocated(kntq.target)));
      await openLoan(u(1000), u(8_000, 6)); // HYPE: 8k of 80k = 10%
      await openLoan(u(100_000), u(18_000, 6), kntq); // KNTQ: 18k of 20k = 90%
      expect(await pool.utilisationBps(hype.target)).to.equal(1000n);
      expect(await pool.utilisationBps(kntq.target)).to.equal(9000n);
      expect(await pool.borrowRate(kntq.target)).to.be.gt((await pool.borrowRate(hype.target)) * 8n);
      await time.increase(YEAR);
      await pool.accrueAll();
      const hi = (await pool.marketDebt(hype.target)) - u(8_000, 6);
      const ki = (await pool.marketDebt(kntq.target)) - u(18_000, 6);
      expect(ki).to.be.closeTo(u(1_440, 6), u(5, 6)); // 18k x 8%
      expect(hi).to.be.closeTo((u(8_000, 6) * 8n * 1000n) / (100n * 9000n), u(1, 6)); // 8k x 0.89%
    });

    it("reallocate moves only free USDC and respects caps", async () => {
      await expect(pool.connect(bob).reallocate(hype.target, ethers.ZeroAddress, 1n)).to.be.reverted;
      await expect(pool.reallocate(hype.target, kntq.target, u(50_000, 6))).to.be.revertedWithCustomError(pool, "CapExceeded");
      await openLoan(u(10_000), u(90_000, 6));
      const free = (await pool.marketAllocated(hype.target)) - (await pool.marketDebt(hype.target));
      await expect(pool.reallocate(hype.target, ethers.ZeroAddress, free + 1n)).to.be.revertedWithCustomError(pool, "NoLiquidity");
      await pool.reallocate(hype.target, ethers.ZeroAddress, free);
      expect(await pool.idle()).to.equal(free);
      await pool.reallocate(ethers.ZeroAddress, kntq.target, free);
      expect(await pool.idle()).to.equal(0n);
    });

    it("withdraw pulls free USDC back out of the markets", async () => {
      await openLoan(u(1000), u(10_000, 6));
      await pool.connect(lp).withdraw(u(85_000, 6), lp.address, lp.address);
      const left = (await pool.marketAllocated(hype.target)) + (await pool.marketAllocated(kntq.target));
      expect(left).to.be.closeTo(u(15_000, 6), u(1, 6));
      expect(await pool.marketAllocated(hype.target)).to.be.gte(await pool.marketDebt(hype.target));
    });

    it("bad debt beyond the safety fund comes off that market's allocation only", async () => {
      await openLoan(u(100), u(3_700, 6)); // 74% at $50
      const kBefore = await pool.marketAllocated(kntq.target);
      const hBefore = await pool.marketAllocated(hype.target);
      await setHype(30); // collateral $3000 vs $3750 debt
      const [kc, kl] = await px();
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, kc, kl);
      expect(await pool.debtOf(hype.target, bob.address)).to.equal(0n);
      expect(await pool.marketAllocated(kntq.target)).to.equal(kBefore);
      expect(await pool.marketAllocated(hype.target)).to.be.lt(hBefore);
    });
  });

  describe("admin", () => {
    it("rejects bad market and fee settings", async () => {
      await expect(pool.setMarket(hype.target, 8000, 8000, 7000, 8500, 500, 1)).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.setMarket(usdc.target, 7000, 8000, 6000, 8500, 500, 1)).to.be.revertedWithCustomError(pool, "BadToken");
      await expect(pool.setReserve(2001, 5000, feeTo.address)).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.connect(bob).setMarket(hype.target, 7000, 8000, 6000, 8500, 500, 1)).to.be.reverted;
    });

    it("disabled market: no new borrows, repay and withdraw still work", async () => {
      await openLoan();
      await pool.disableMarket(hype.target);
      const [kc, kl] = await px();
      await expect(pool.connect(bob).borrow(hype.target, u(1, 6), bob.address, kc, kl)).to.be.revertedWithCustomError(pool, "MarketOff");
      await pool.connect(bob).repay(hype.target, ethers.MaxUint256, bob.address);
      const none = { price: 0, timestamp: 0, signature: "0x" };
      await pool.connect(bob).withdrawCollateral(hype.target, u(100), bob.address, none, none);
    });
  });

  it("invariant: random actions keep cash + debt = LP assets + fees + safety", async () => {
    const actors = [bob, lp2, liq];
    for (const a of actors) await pool.connect(a).supplyCollateral(hype.target, u(1000), a.address);
    let seed = 7;
    const ok = [0, 0, 0, 0, 0, 0];
    const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), Math.floor(seed / 65536) % n);
    for (let i = 0; i < 120; i++) {
      const a = actors[rnd(3)];
      const op = rnd(6);
      try {
        if (op === 0) {
          const [kc, kl] = await px();
          await pool.connect(a).borrow(hype.target, u(rnd(20000) + 1, 6), a.address, kc, kl);
        } else if (op === 1) await pool.connect(a).repay(hype.target, u(rnd(3000) + 1, 6), a.address);
        else if (op === 2) await pool.connect(a).deposit(u(rnd(20000) + 1, 6), a.address);
        else if (op === 3) await pool.connect(a).redeem((await pool.balanceOf(a.address)) / 2n, a.address, a.address);
        else if (op === 4) await setHype(Math.round(hypeUsd * (85 + rnd(30))) / 100);
        else {
          const [kc, kl] = await px();
          await pool.connect(liq).liquidate(hype.target, actors[rnd(3)].address, ethers.MaxUint256, kc, kl);
        }
        ok[op]++;
      } catch (_) {}
      await time.increase(rnd(86400));
      // the relayers push on their heartbeat: both answers stay valid
      await hfeed.set(f8(hypeUsd));
      await ufeed.set(f8(1));
      await pool.accrueAll();
      const cash = await usdc.balanceOf(pool.target);
      const debt = await pool.totalDebt();
      const lhs = cash + debt;
      const rhs = (await pool.totalAssets()) + (await pool.protocolFees()) + (await pool.safetyFund());
      expect(lhs).to.be.closeTo(rhs, 5n);
      // per-market debt never exceeds total
      expect(await pool.marketDebt(hype.target)).to.be.lte(debt + 2n);
    }
    // the run exercised borrows, repays, deposits, redeems and liquidations
    for (const n of ok) expect(n).to.be.gt(0);
  });
});
