// Regression tests for the medium findings of the Zero Cool audit of credit-contracts @ be93989f:
// M-02 (keeper-free route while the keeper is alive), M-04 (fallback price parked in an empty pool tail),
// M-03 / M-05 (send tax paid from the shared balance), M-06 (token that moves funds and returns false) and
// M-07 (gas-burning token sends). M-01 is in the app.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };

describe("Zero Cool audit: medium findings", () => {
  let pm, pool, credit, hype, usdc, owner, lp, bob, liq, keeper, feeTo, lender, hfeed, ufeed;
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
  const events = async (tx, c) =>
    (await (await tx).wait()).logs.map((l) => { try { return c.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  const terms = (o) => ({ loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 0, duration: 30 * DAY, thresholdBps: 0, bonusBps: 0, ...o });
  const exp = async () => (await time.latest()) + 3600;

  beforeEach(async () => {
    [owner, lp, bob, liq, keeper, feeTo, lender] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    hypeUsd = 50;

    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, feed: ethers.ZeroAddress, feedMaxAge: 0, ...o });
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ maxDeviationBps: 150, feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMinDebt(u(10, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));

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

  describe("M-02: a keeper price used here keeps the keeper-free route closed", () => {
    it("Pool: with no heartbeat but a keeper price used 2 minutes ago, a liquidation must bring a keeper price", async () => {
      await open(u(100), u(3_500, 6)); // 70% at $50
      await time.increase(2 * 60);
      await pool.connect(bob).borrow(hype.target, u(10, 6), bob.address, await kh(), NO_PRICE); // the Pool passes it on as a heartbeat (ZC-H-02)
      await time.increase(2 * 60);
      // 4 minutes after the open, 2 after the borrow: the keeper is alive, the route can't even be armed
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(pm.armFallback(hype.target)).to.be.revertedWithCustomError(pm, "BadConfig");
      await setHype(42); // 83.5%
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE);
    });

    it("Pool: after 3 minutes with no keeper price anywhere, route B opens 2 minutes after the arm (ZC-M-11)", async () => {
      await open(u(100), u(3_500, 6));
      await setHype(43);
      await pm.heartbeat(hype.target, await kh()); // the keeper's last word: $43
      await setHype(42);
      await time.increase(3 * 60 + 1);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(pm, "NotEnoughSources"); // not armed
      await pm.connect(liq).armFallback(hype.target);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(pm, "NotEnoughSources"); // armed, the delay runs
      await time.increase(2 * 60);
      // the feed's answer is from before the arm: it does not count
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await setHype(42);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE))
        .to.emit(pool, "Liquidated");
    });

    it("Credit: the same gate for a level loan", async () => {
      await credit.connect(bob).createOffer(false, terms({ collateral: u(25), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE); // 80% at $50
      await time.increase(2 * 60);
      await credit.ltvBps(1, await kh(), NO_PRICE); // a view: records nothing
      await credit.connect(bob).createOffer(false, terms({ collateral: u(30), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await setHype(44);
      await credit.connect(lender).take(2, u(1_000, 6), await kh(), NO_PRICE); // Credit passes the keeper price on as a heartbeat
      expect(await pm.lastKeeperPrice(hype.target)).to.equal(u(44));
      await time.increase(2 * 60);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(pm.armFallback(hype.target)).to.be.revertedWithCustomError(pm, "BadConfig");
      await setHype(43); // 93%
      await expect(credit.connect(lender).liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await time.increase(2 * 60);
      await pm.armFallback(hype.target);
      await expect(credit.connect(lender).liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await time.increase(2 * 60);
      await setHype(43);
      // without a keeper price only the lender liquidates (audit 3 M-19)
      await expect(credit.connect(liq).liquidate(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "NotLender");
      await expect(credit.connect(lender).liquidate(1, NO_PRICE, NO_PRICE)).to.emit(credit, "LoanLiquidated");
    });
  });

  describe("M-03: Credit sends exactly what it owes, or stops", () => {
    let tax;
    beforeEach(async () => {
      tax = await (await ethers.getContractFactory("SendTaxToken")).deploy();
      await credit.setAllowedTokens([tax.target], true);
      for (const s of [bob, lender, liq]) {
        await tax.mint(s.address, u(1_000));
        await tax.connect(s).approve(credit.target, ethers.MaxUint256);
      }
    });

    it("a tax switched on after listing can't take other makers' escrow through cancel", async () => {
      await credit.connect(bob).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(liq).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await tax.setTax(5_000); // 50% on top, paid by the sender
      await expect(credit.connect(liq).cancelOffer(2)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
      expect(await tax.balanceOf(credit.target)).to.equal(u(200)); // bob's escrow is untouched
      await tax.setTax(0);
      await credit.connect(liq).cancelOffer(2);
      await credit.connect(bob).cancelOffer(1);
      expect(await tax.balanceOf(credit.target)).to.equal(0n);
    });

    it("the same for a counter-offer's escrow", async () => {
      await credit.connect(lender).createOffer(true, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).proposeCounter(1, terms({ collToken: tax.target, collateral: u(120) }), await exp());
      await credit.connect(liq).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await tax.setTax(1_000);
      await expect(credit.connect(bob).withdrawCounter(1)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
    });

    it("a repayment still goes through, and the token is disallowed so no new escrow pays for it", async () => {
      await credit.connect(bob).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await credit.connect(liq).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await tax.setTax(1_000);
      const ev = await events(credit.connect(bob).repay(1), credit);
      expect(ev.find((e) => e.name === "SendOverdrawn").args.taken).to.equal(u(110));
      expect(await credit.allowedToken(tax.target)).to.equal(false);
      expect(await tax.balanceOf(bob.address)).to.equal(u(1_000)); // the collateral came back
      await expect(credit.connect(liq).createOffer(false, terms({ collToken: tax.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false))
        .to.be.revertedWithCustomError(credit, "TokenNotAllowed");
    });
  });

  describe("M-06: a payout that left Credit is never parked as well", () => {
    it("a token that moves the funds and returns false: repay pays once, nothing is parked", async () => {
      const lie = await (await ethers.getContractFactory("LyingToken")).deploy();
      await credit.setAllowedTokens([lie.target], true);
      await lie.mint(bob.address, u(100));
      await lie.connect(bob).approve(credit.target, ethers.MaxUint256);
      await credit.connect(bob).createOffer(false, terms({ collToken: lie.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await lie.setLie(true);
      await credit.connect(bob).repay(1);
      expect(await lie.balanceOf(bob.address)).to.equal(u(100));
      expect(await credit.claimable(bob.address, lie.target)).to.equal(0n);
    });

    it("a payout that really failed is still parked in full (blocklisted receiver)", async () => {
      const blk = await (await ethers.getContractFactory("BlocklistToken")).deploy();
      await credit.setAllowedTokens([blk.target], true);
      await blk.mint(bob.address, u(100, 6));
      await blk.connect(bob).approve(credit.target, ethers.MaxUint256);
      await credit.connect(bob).createOffer(false, terms({ collToken: blk.target, collateral: u(100, 6) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await blk.block_(bob.address);
      await credit.connect(bob).repay(1);
      expect(await credit.claimable(bob.address, blk.target)).to.equal(u(100, 6));
    });
  });

  describe("M-07: a gas-burning token can't make repay() run out of gas", () => {
    it("the lender's payout in a burning loan token is parked and the borrower gets the collateral back", async () => {
      const burn = await (await ethers.getContractFactory("GasBurnToken")).deploy();
      await credit.setAllowedTokens([burn.target], true);
      for (const s of [bob, lender]) {
        await burn.mint(s.address, u(10_000, 6));
        await burn.connect(s).approve(credit.target, ethers.MaxUint256);
      }
      await credit.setInterestFee(1_000);
      await credit.connect(lender).createOffer(true, terms({ loanToken: burn.target, aprBps: 1_000 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await burn.setBurn(true);
      const h0 = await hype.balanceOf(bob.address);
      const tx = await credit.connect(bob).repay(1, { gasLimit: 2_000_000 });
      expect((await tx.wait()).gasUsed).to.be.lt(1_000_000n);
      expect(await hype.balanceOf(bob.address)).to.equal(h0 + u(40));
      expect(await credit.claimable(lender.address, burn.target)).to.be.gt(u(1_000, 6));
    });

    it("a caller can't starve a payout of gas to force a park", async () => {
      await credit.connect(bob).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await expect(credit.connect(bob).repay(1, { gasLimit: 200_000 })).to.be.reverted;
      expect(await credit.claimable(lender.address, usdc.target)).to.equal(0n);
    });
  });

  describe("M-07: normal payouts are untouched", () => {
    it("a standard USDC loan repays with nothing parked, and the fee goes out too", async () => {
      await credit.setFee(0, feeTo.address);
      await credit.setInterestFee(1_000);
      await credit.connect(lender).createOffer(true, terms({ aprBps: 1_000 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      const f0 = await usdc.balanceOf(feeTo.address);
      await credit.connect(bob).repay(1);
      expect(await usdc.balanceOf(feeTo.address)).to.be.gt(f0);
      expect(await credit.claimable(lender.address, usdc.target)).to.equal(0n);
      expect(await credit.claimable(feeTo.address, usdc.target)).to.equal(0n);
      expect(await credit.allowedToken(usdc.target)).to.equal(true);
    });

    it("a Credit liquidation of a level loan pays both legs in full", async () => {
      await credit.connect(bob).createOffer(false, terms({ collateral: u(25), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE);
      await setHype(43);
      const l0 = await hype.balanceOf(lender.address), b0 = await hype.balanceOf(bob.address);
      await credit.connect(liq).liquidate(1, await kh(), NO_PRICE);
      const toLender = (await hype.balanceOf(lender.address)) - l0, toBob = (await hype.balanceOf(bob.address)) - b0;
      expect(toLender + toBob).to.equal(u(25));
      expect(await credit.claimable(lender.address, hype.target)).to.equal(0n);
    });
  });

  describe("M-05: Pool collateral leaves exactly, or the market stops", () => {
    let tax, tfeed;
    beforeEach(async () => {
      tax = await (await ethers.getContractFactory("SendTaxToken")).deploy();
      tfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
      await pm.configureToken(tax.target, { enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: tfeed.target, feedMaxAge: 22_200 });
      await pool.setMarket(tax.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
      await pool.reallocate(hype.target, tax.target, u(50_000, 6));
      for (const s of [bob, liq]) {
        await tax.mint(s.address, u(1_000));
        await tax.connect(s).approve(pool.target, ethers.MaxUint256);
      }
    });
    const kt = (usd) => sign(tax.target, usd);

    it("a withdrawal with a tax on top reverts instead of taking other positions' collateral", async () => {
      await pool.connect(bob).supplyCollateral(tax.target, u(100), bob.address);
      await pool.connect(liq).supplyCollateral(tax.target, u(100), liq.address);
      await tax.setTax(5_000);
      await expect(pool.connect(liq).withdrawCollateral(tax.target, u(100), liq.address, NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(pool, "BadToken");
      expect(await tax.balanceOf(pool.target)).to.equal(u(200));
    });

    it("a liquidation still goes through, and the market stops taking new collateral", async () => {
      await pool.connect(bob).supplyCollateral(tax.target, u(100), bob.address);
      await pool.connect(bob).borrow(tax.target, u(3_500, 6), bob.address, await kt(50), NO_PRICE);
      await pool.connect(liq).supplyCollateral(tax.target, u(100), liq.address); // another position's collateral
      await tfeed.set(f8(42));
      await tax.setTax(1_000);
      const ev = await events(pool.connect(liq).liquidate(tax.target, bob.address, ethers.MaxUint256, await kt(42), NO_PRICE), pool);
      expect(ev.find((e) => e.name === "Liquidated")).to.not.equal(undefined);
      expect(ev.find((e) => e.name === "SendOverdrawn")).to.not.equal(undefined);
      expect((await pool.markets(tax.target)).enabled).to.equal(false);
      await expect(pool.connect(liq).supplyCollateral(tax.target, u(1), liq.address)).to.be.revertedWithCustomError(pool, "MarketOff");
    });
  });
});
