// Regression tests for the Zero Cool fix review of credit-contracts @ 5093b40: the findings it left open
// (ZC-H-04, M-04, M-14, M-17, M-19, L-06) and the ones it added (ZC-H-06, M-32 to M-37, L-23 to L-27).
// ZC-M-03 (the 24 hour default notice) is tested in EquatorCredit.test.js, and the keeper-free route's window
// and floor rules (ZC-M-04) also in AuditFixes.test.js.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
// tick of a pool that quotes `usd` USDC (6 decimals) for one whole token of `dec` decimals
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("Zero Cool fix review", () => {
  let pm, pool, credit, hype, usdc, owner, lp, bob, carol, liq, keeper, feeTo, lender, hfeed, ufeed;
  let hypeUsd, T, Feed;

  const sign = async (token, usd, ts) => {
    ts = ts ?? (await time.latest());
    const price = u(usd);
    const inner = ethers.keccak256(
      coder.encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts])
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
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 22_200, ...o });
  const fund = async (token, signers, amount) => {
    for (const s of signers) {
      await token.mint(s.address, amount);
      for (const c of [pool, credit]) await token.connect(s).approve(c.target, ethers.MaxUint256);
    }
  };
  // list `token` (already deployed) with its own feed at `usd`; returns the feed
  const list = async (token, usd, o = {}) => {
    const f = await Feed.deploy(8, f8(usd));
    await pm.configureToken(token.target, cfg({ feed: f.target, ...o }));
    return f;
  };
  const open = (k, liquidation = false) => pm.getRiskPrices(hype.target, usdc.target, k, NO_PRICE, liquidation);
  /** No heartbeat for KEEPER_SILENCE, the route armed, ARM_DELAY passed. */
  const silence = async (token = hype) => {
    await time.increase(3 * 60 + 1);
    await pm.connect(liq).armFallback(token.target);
    await time.increase(2 * 60);
  };

  beforeEach(async () => {
    [owner, lp, bob, carol, liq, keeper, feeTo, lender] = await ethers.getSigners();
    T = await ethers.getContractFactory("MockERC20");
    Feed = await ethers.getContractFactory("MockFeed");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    hypeUsd = 50;

    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));

    await fund(usdc, [lp, bob, carol, liq, lender], u(10_000_000, 6));
    await fund(hype, [lp, bob, carol, liq, lender], u(1_000_000));
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  describe("opens: no price the feed has already left", () => {
    it("H-04: a Credit threshold loan is not taken past its level once F has fallen, whatever the keeper price says", async () => {
      // 1,000 USDC on 24 HYPE: 83.3% at $50, under the 85% open bound of a 90% level
      await credit.connect(bob).createOffer(false, terms({ collateral: u(24), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      const k = await kh(); // signed at $50, just before the fall
      await hfeed.set(f8(45)); // 92.6% at F
      await expect(credit.connect(lender).take(1, u(1_000, 6), k, NO_PRICE)).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
      await hfeed.set(f8(50));
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE);
    });

    it("M-19: a fresh feed bounds the collateral of an open; a feed that fails or is old stops opens", async () => {
      const k = await kh(); // the last keeper price before the move
      await hfeed.set(f8(47)); // the feed has followed
      expect((await open(k))[0]).to.equal(u(47));
      await credit.connect(bob).createOffer(false, terms({ collateral: u(24), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      // 88.7% at the feed's $47
      await expect(credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE)).to.be.revertedWithCustomError(credit, "OpensLiquidatable");
      // a feed above the keeper price changes nothing: the lower one counts
      await hfeed.set(f8(55));
      expect((await open(await kh()))[0]).to.equal(u(50));
      // with no valid F nothing opens (v7: opens need both sources)
      await hfeed.setBroken(true);
      await expect(open(await kh())).to.be.revertedWithCustomError(pm, "StaleFeed");
      await hfeed.setBroken(false);
      await hfeed.setAt(f8(47), (await time.latest()) - 8 * 3600);
      await expect(open(await kh())).to.be.revertedWithCustomError(pm, "StaleFeed");
    });
  });

  describe("the keeper-free route", () => {
    const route = () => pm.getLiquidationPrices(hype.target, usdc.target, NO_PRICE, NO_PRICE);

    it("M-35: a feed answer from before the arm does not price route B; one given since does", async () => {
      await pm.heartbeat(hype.target, await sign(hype.target, 50));
      await hfeed.set(f8(40)); // the feed's last push, a moment after the keeper's last word: one outage stops both
      await silence();
      expect(await pm.feedPrice(hype.target)).to.equal(u(40)); // still inside feedMaxAge
      await expect(route()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // the feed pushes again: it is alive, and it prices the route
      await hfeed.set(f8(40));
      await ufeed.set(f8(1));
      const [pa, , low] = await route();
      expect(pa).to.equal(u(40));
      expect(low).to.equal(pa);
      // ten minutes later the same answer is too old for route B
      await pm.connect(liq).armFallback(hype.target);
      await time.increase(10 * 60 + 1);
      await pm.connect(liq).armFallback(hype.target);
      await expect(route()).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // a heartbeat closes the route
      await pm.heartbeat(hype.target, await kh());
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
    });

    it("L-26: a token that is disabled loses its recorded keeper price, so a new listing is not bounded by it", async () => {
      const mon = await T.deploy("Montra", "MONTRA", 18);
      const mfeed = await list(mon, 1, { maxDeviationBps: 500 });
      await pm.heartbeat(mon.target, await sign(mon.target, 1));
      expect(await pm.lastKeeperPrice(mon.target)).to.equal(u(1));
      await pm.disableToken(mon.target);
      expect(await pm.lastKeeperPrice(mon.target)).to.equal(0n);
      // listed again after its price doubled
      await mfeed.set(f8(2));
      await pm.configureToken(mon.target, cfg({ feed: mfeed.target, maxDeviationBps: 500 }));
      expect((await pm.getRiskPrices(mon.target, usdc.target, await sign(mon.target, 2), NO_PRICE, false))[0]).to.equal(u(2));
    });
  });

  describe("a feed that answers something else", () => {
    let raw, good;
    const round = (answer, at) => coder.encode(["uint256", "uint256", "uint256", "uint256", "uint256"], [1, answer, at, at, 1]);
    const dec = (d) => coder.encode(["uint256"], [d]);
    beforeEach(async () => {
      raw = await (await ethers.getContractFactory("RawFeed")).deploy();
      good = round(50n * 10n ** 8n, await time.latest());
      await raw.set(good, dec(8));
      await pm.configureToken(hype.target, cfg({ feed: raw.target, feedMaxAge: 7 * 3600 }));
      expect(await pm.feedPrice(hype.target)).to.equal(u(50));
    });

    it("L-24: a short, empty, negative or absurd answer reads as no answer, and never reverts a liquidation", async () => {
      const now = await time.latest();
      const bad = [
        "0x", // nothing at all, as an address without code answers
        coder.encode(["uint256", "uint256"], [1, 50n * 10n ** 8n]), // two words
        round(2n ** 255n, now), // a negative answer
        round(10n ** 64n, now), // would overflow once scaled
        round(0, now),
        round(50n * 10n ** 8n, now + 1_000), // dated in the future
      ];
      for (const b of bad) {
        await raw.set(b, dec(8));
        expect(await pm.feedPrice(hype.target)).to.equal(0n);
        // a liquidation goes on at K alone (keeperAlone is on); an open waits for F
        expect((await open(await sign(hype.target, 46), true))[0]).to.equal(u(46));
        await expect(open(await sign(hype.target, 46))).to.be.revertedWithCustomError(pm, "StaleFeed");
      }
      await raw.set(good, dec(8));
      expect(await pm.feedPrice(hype.target)).to.equal(u(50));
    });

    it("L-25: a feed that changes its decimals reads as no answer, not as a price a hundred times off", async () => {
      await raw.set(round(50n * 10n ** 6n, await time.latest()), dec(6)); // $50, now in 6 decimals
      expect(await pm.feedPrice(hype.target)).to.equal(0n);
      await raw.set(good, "0x"); // decimals() fails
      expect(await pm.feedPrice(hype.target)).to.equal(0n);
      // route B has no answer to use, as with a feed that fails
      await pm.heartbeat(hype.target, await sign(hype.target, 50));
      await silence();
      await raw.set(round(50n * 10n ** 6n, await time.latest()), dec(6));
      await expect(pm.getLiquidationPrices(hype.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
    });
  });

  describe("Pool", () => {
    it("H-06: accrue on a token that is not a market writes nothing, so the owner's listing still lists it", async () => {
      const x = await T.deploy("Token X", "X", 18);
      await list(x, 2);
      await pool.connect(bob).accrue(x.target);
      expect((await pool.markets(x.target)).lastAccrual).to.equal(0n);
      expect((await pool.markets(x.target)).borrowIndex).to.equal(0n);
      const count = await pool.marketCount();
      await pool.setMarket(x.target, 7500, 8000, 7000, 8500, 500, u(10_000, 6));
      expect(await pool.marketCount()).to.equal(count + 1n);
      expect(await pool.marketList(count)).to.equal(x.target);
      // the vault's books count it: a deposit fills it, and its debt stays in totalAssets
      await pool.connect(lp).deposit(u(50_000, 6), lp.address);
      expect(await pool.marketAllocated(x.target)).to.be.gt(0n);
      await fund(x, [bob], u(10_000));
      await pool.connect(bob).supplyCollateral(x.target, u(1_000), bob.address);
      const assets = await pool.totalAssets();
      await pool.connect(bob).borrow(x.target, u(400, 6), bob.address, await sign(x.target, 2), NO_PRICE);
      expect(await pool.totalAssets()).to.be.closeTo(assets, 2n);
      // disabled and enabled again: still listed once
      await pool.disableMarket(x.target);
      await pool.setMarket(x.target, 7500, 8000, 7000, 8500, 500, u(10_000, 6));
      expect(await pool.marketCount()).to.equal(count + 1n);
    });

    describe("a market whose collateral the Pool no longer holds in full", () => {
      let F, fpool;
      beforeEach(async () => {
        F = await (await ethers.getContractFactory("FreezeToken")).deploy(18);
        fpool = await list(F, 50);
        await pool.setMarket(F.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
        await pool.reallocate(hype.target, F.target, u(20_000, 6));
        await fund(F, [bob, carol], u(1_000));
        await pool.connect(bob).supplyCollateral(F.target, u(100), bob.address);
        await pool.connect(bob).borrow(F.target, u(3_500, 6), bob.address, await sign(F.target, 50), NO_PRICE); // 70%
        await fpool.set(f8(42)); // 83.3%
        await F.claw(pool.target, u(95)); // the issuer took 95 of the 100 back: the Pool holds 5
      });

      it("M-32: a liquidator is not charged for collateral the Pool can't deliver", async () => {
        const before = await usdc.balanceOf(liq.address);
        await expect(pool.connect(liq).liquidate(F.target, bob.address, ethers.MaxUint256, await sign(F.target, 42), NO_PRICE)).to.be.revertedWithCustomError(pool, "Short");
        expect(await usdc.balanceOf(liq.address)).to.equal(before);
        expect(await pool.parked(F.target)).to.equal(0n);
        // what the balance covers can still be liquidated, and is delivered: 100 USDC for 2.5 F
        const ev = await events(pool.connect(liq).liquidate(F.target, bob.address, u(100, 6), await sign(F.target, 42), NO_PRICE), pool);
        const l = ev.find((e) => e.name === "Liquidated").args;
        expect(l.repaid).to.equal(u(100, 6));
        expect(await F.balanceOf(liq.address)).to.equal(l.seized);
        expect(await pool.claimable(liq.address, F.target)).to.equal(0n);
      });

      it("M-32 / M-33: the owner books the loss of the short market, and what is paid back later goes to the safety fund", async () => {
        const assets = await pool.totalAssets();
        const ev = await events(pool.impairMarket(F.target), pool); // the token still moves: the shortfall is the reason
        const bad = ev.find((e) => e.name === "BadDebt").args;
        expect(await pool.totalAssets()).to.be.closeTo(assets - bad.socialised, 2n);
        // a deposit placed after the write-off, around the repayment, gains nothing from it
        const shares = await pool.connect(carol).deposit.staticCall(u(50_000, 6), carol.address);
        await pool.connect(carol).deposit(u(50_000, 6), carol.address);
        const mid = await pool.totalAssets();
        const fundBefore = await pool.safetyFund();
        await pool.connect(bob).repay(F.target, u(1_000, 6), bob.address);
        expect(await pool.totalAssets()).to.be.closeTo(mid, 2n);
        expect(await pool.safetyFund()).to.equal(fundBefore + u(1_000, 6));
        expect(await pool.previewRedeem(shares)).to.be.closeTo(u(50_000, 6), 2n);
        // a liquidation in the impaired market pays the safety fund too
        await fpool.set(f8(30)); // 2,500 owed on 100 F: 83.3%
        const ev2 = await events(pool.connect(liq).liquidate(F.target, bob.address, u(100, 6), await sign(F.target, 30), NO_PRICE), pool);
        const repaid = ev2.find((e) => e.name === "Liquidated").args.repaid;
        expect(await pool.safetyFund()).to.equal(fundBefore + u(1_000, 6) + repaid);
        expect(await pool.totalAssets()).to.be.closeTo(mid, 2n);
      });
    });
  });

  describe("Credit: a token that lost balance", () => {
    let F;
    beforeEach(async () => {
      F = await (await ethers.getContractFactory("FreezeToken")).deploy(18);
      await credit.setAllowedTokens([F.target], true);
      await fund(F, [bob, lender], u(10_000));
    });

    it("M-37: when the lender's share of a liquidation parks, the borrower's surplus does not leave on its cash", async () => {
      const fpool = await list(F, 50);
      await credit.setThresholdToken(F.target, 9000);
      // 1,000 USDC on 25 F: 80% at $50
      await credit.connect(bob).createOffer(false, terms({ collToken: F.target, collateral: u(25), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await sign(F.target, 50), NO_PRICE);
      await fpool.set(f8(43)); // 93%
      await F.claw(credit.target, u(24)); // Credit holds 1 F of the 25: enough for the surplus, not for the lender
      const bobBefore = await F.balanceOf(bob.address);
      const ev = await events(credit.connect(liq).liquidate(1, await sign(F.target, 43), NO_PRICE), credit);
      const l = ev.find((e) => e.name === "LoanLiquidated").args;
      expect(l.toBorrower).to.be.gt(0n);
      expect(l.toBorrower).to.be.lt(u(1));
      // both shares park, and the cash that is there is kept for the lender's
      expect(await F.balanceOf(bob.address)).to.equal(bobBefore);
      expect(await credit.claimable(lender.address, F.target)).to.equal(l.toLender);
      expect(await credit.claimable(bob.address, F.target)).to.equal(l.toBorrower);
      expect(await credit.reserved(F.target)).to.equal(u(1));
      expect(await credit.reservedOf(lender.address, F.target)).to.equal(u(1));
      // the borrower can't take the surplus out ahead of the lender; the lender takes what is there
      await expect(credit.connect(bob).withdrawClaimable(F.target)).to.be.revertedWithCustomError(credit, "Short");
      await credit.connect(lender).withdrawClaimableTo(F.target, lender.address, u(1));
      expect(await F.balanceOf(credit.target)).to.equal(0n);
      expect(await credit.reserved(F.target)).to.equal(0n);
    });

    it("M-37: with the balance whole, both shares are sent as before and nothing is kept back", async () => {
      const fpool = await list(F, 50);
      await credit.setThresholdToken(F.target, 9000);
      await credit.connect(bob).createOffer(false, terms({ collToken: F.target, collateral: u(25), thresholdBps: 9000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await sign(F.target, 50), NO_PRICE);
      await fpool.set(f8(43));
      await credit.connect(liq).liquidate(1, await sign(F.target, 43), NO_PRICE);
      expect(await F.balanceOf(credit.target)).to.equal(0n);
      expect(await credit.reserved(F.target)).to.equal(0n);
      expect(await credit.claimable(lender.address, F.target)).to.equal(0n);
    });

    it("L-27: a balance under the cash kept for parked claims does not lock those claims in", async () => {
      await credit.connect(lender).createOffer(true, terms({ loanToken: F.target, principal: u(1_000) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000), NO_PRICE, NO_PRICE);
      await F.freeze(lender.address, true); // the lender's repayment will park
      await credit.connect(bob).repay(1);
      expect(await credit.reserved(F.target)).to.equal(u(1_000));
      await F.freeze(lender.address, false);
      await F.claw(credit.target, u(400)); // 600 left for 1,000 kept
      // the claimant the cash was kept for takes what is there
      await credit.connect(lender).withdrawClaimableTo(F.target, lender.address, u(600));
      expect(await F.balanceOf(credit.target)).to.equal(0n);
      expect(await credit.claimable(lender.address, F.target)).to.equal(u(400));
      expect(await credit.reserved(F.target)).to.equal(u(400));
      // the rest is still kept for it: nobody's escrow leaves ahead of it
      await credit.connect(bob).createOffer(true, terms({ loanToken: usdc.target }), ethers.ZeroAddress, await exp(), false);
      await F.mint(credit.target, u(400));
      await credit.connect(lender).withdrawClaimable(F.target);
      expect(await credit.reserved(F.target)).to.equal(0n);
    });
  });
});
