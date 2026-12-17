// The 24 hour timelock (plan version 4; the outside reviewer asked for 48 hours, the team chose 24). An outside reviewer showed that the owner (the team's Safe) could list a
// token, point it at a feed of its own, set its own price signer and borrow the Pool's free USDC, all in one moment.
// OwnerTimelock becomes the owner of the four contracts: listing tokens and markets and changing feeds wait 24 hours;
// pausing, delisting and the keeper settings stay instant. PriceModule adds one rule for the signer, which stays
// instant: a signer set by setKeeperSigner does not price a liquidation alone for 24 hours (SIGNER_WAIT).
//
// Three parts: (1) the reviewer's scenario on the set without the timelock, (2) the timelock, (3) what a Safe that
// is no longer the team's can still do at once with its own signer, measured.
//
// NO_SIGNER_WAIT=1 runs part 3's last block against a PriceModule without the signer rule (the plan's evidence that
// the timelock alone, with an instant signer change, leaves the Pool's collateral within reach).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const WAIT = 24 * 3600;
const fmt = (x, d = 6) => Number(ethers.formatUnits(x, d)).toLocaleString("en-US", { maximumFractionDigits: 2 });

describe("24 hour timelock on the owner (plan version 4)", () => {
  let pm, pool, credit, otc, tl, hype, usdc, hfeed, ufeed;
  let deployer, safe, lp, bob, carol, lender, liq, keeper, feeTo, evil, anyone;
  let loanId;

  const signAs = async (who, token, usd, ts) => {
    const price = u(usd);
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts]));
    return { price, timestamp: ts, signature: await who.signMessage(ethers.getBytes(inner)) };
  };
  /** A price signed by `who` for the next block, which is mined one second from now. */
  const fresh = async (who, token, usd) => {
    const ts = (await time.latest()) + 1;
    await time.setNextBlockTimestamp(ts);
    return signAs(who, token, usd, ts);
  };
  const cfg = (feed) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed, feedMaxAge: 22_200 });
  const call = (c, fn, args) => c.interface.encodeFunctionData(fn, args);
  /** The owner's call through the timelock, on the instant path. */
  const now_ = (c, fn, args = [], from = safe) => tl.connect(from).instant(c.target, call(c, fn, args));
  const later = (c, fn, args = [], from = safe) => tl.connect(from).schedule(c.target, call(c, fn, args));
  const run = (c, fn, args = [], from = safe) => tl.connect(from).execute(c.target, call(c, fn, args));
  const refreshFeeds = async (hypeUsd = 40) => {
    await hfeed.set(f8(hypeUsd));
    await ufeed.set(f8(1));
  };

  /** The set as the deploy script leaves it, owned by `owner`: WHYPE at $40, 100,000 USDC from an LP, bob's healthy
   *  loan of 20,000 USDC on 1,000 WHYPE (50%), carol's Credit level loan of 7,800 USDC on 300 WHYPE (65%). */
  const deploySet = async (owner) => {
    const Tk = await ethers.getContractFactory("MockERC20");
    const Feed = await ethers.getContractFactory("MockFeed");
    hype = await Tk.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await Tk.deploy("USD Coin", "USDC", 6);
    hfeed = await Feed.deploy(8, f8(40));
    ufeed = await Feed.deploy(8, f8(1));
    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.connect(owner).configurePegged(usdc.target, 6, 200, ufeed.target, 25_200);
    await pm.connect(owner).setUsdToken(usdc.target);
    await pm.connect(owner).configureToken(hype.target, cfg(hfeed.target));
    await pm.connect(owner).setRouteB(hype.target, true);
    await pm.connect(owner).setKeeperAlone(hype.target, true);
    await pm.connect(owner).setKeeperMaxAge(15);
    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.connect(owner).setMarket(hype.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6));
    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.connect(owner).setAllowedTokens([usdc.target, hype.target], true);
    await credit.connect(owner).setThresholdToken(hype.target, 8000);
    await credit.connect(owner).setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.connect(owner).setAllowedTokens([usdc.target, hype.target], true);
    for (const s of [lp, bob, carol, lender, liq, evil, safe]) {
      await usdc.mint(s.address, u(1_000_000, 6));
      await hype.mint(s.address, u(100_000));
      for (const c of [pool, credit]) for (const t of [usdc, hype]) await t.connect(s).approve(c.target, ethers.MaxUint256);
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
    await pool.connect(bob).supplyCollateral(hype.target, u(1000), bob.address);
    await pool.connect(bob).borrow(hype.target, u(20_000, 6), bob.address, await fresh(keeper, hype.target, 40), NO_PRICE);
    const terms = { loanToken: usdc.target, collToken: hype.target, principal: u(7_800, 6), collateral: u(300), aprBps: 500, duration: 30 * 86400, thresholdBps: 8000, bonusBps: 500 };
    await credit.connect(carol).createOffer(false, terms, ethers.ZeroAddress, (await time.latest()) + 3600, false);
    await credit.connect(lender).take(1, terms.principal, await fresh(keeper, hype.target, 40), NO_PRICE);
    loanId = await credit.loanCount();
  };

  /** The handover of the deploy script: the four go to the timelock, the timelock goes to the Safe. */
  const handOver = async () => {
    tl = await (await ethers.getContractFactory("OwnerTimelock")).deploy(deployer.address, pm.target, pool.target, credit.target, otc.target);
    for (const c of [pm, pool, credit, otc]) {
      await c.connect(deployer).transferOwnership(tl.target);
      await now_(c, "acceptOwnership", [], deployer);
    }
    await tl.connect(deployer).transferOwnership(safe.address);
    await tl.connect(safe).acceptOwnership();
  };

  beforeEach(async () => {
    [deployer, safe, lp, bob, carol, lender, liq, keeper, feeTo, evil, anyone] = await ethers.getSigners();
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("1. without the timelock: the reviewer's scenario", () => {
    it("the Safe lists its own token with its own feed and signer and borrows all the free USDC in one moment", async () => {
      await deploySet(safe);
      const free = await usdc.balanceOf(pool.target);
      expect(free).to.equal(u(80_000, 6));
      expect(await pool.maxWithdraw(lp.address)).to.be.closeTo(u(80_000, 6), u(1, 6));
      // every step below is the owner's, with no delay
      const fake = await (await ethers.getContractFactory("MockERC20")).connect(safe).deploy("Fake", "FAKE", 18);
      const fakeFeed = await (await ethers.getContractFactory("MockFeed")).connect(safe).deploy(8, f8(1_000_000));
      await fake.mint(safe.address, u(1));
      await fake.connect(safe).approve(pool.target, ethers.MaxUint256);
      await pm.connect(safe).setKeeperSigner(evil.address);
      await pm.connect(safe).configureToken(fake.target, cfg(fakeFeed.target));
      await pool.connect(safe).setMarket(fake.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6));
      const take = await pool.maxWithdraw(lp.address); // what an LP could withdraw: the unborrowed USDC
      await pool.connect(safe).reallocate(hype.target, fake.target, take);
      await pool.connect(safe).supplyCollateral(fake.target, u(1), safe.address);
      const before = await usdc.balanceOf(safe.address);
      await pool.connect(safe).borrow(fake.target, take, safe.address, await fresh(evil, fake.target, 1_000_000), NO_PRICE);
      expect((await usdc.balanceOf(safe.address)) - before).to.equal(take);
      expect(take).to.be.closeTo(free, u(1, 6));
      expect(await usdc.balanceOf(pool.target)).to.be.lt(u(1, 6));
      expect(await pool.maxWithdraw(lp.address)).to.be.lt(u(1, 6));
      console.log(`        without the timelock: ${fmt(take)} of the Pool's ${fmt(free)} free USDC left against 1 token of the owner's own; an LP can withdraw ${fmt(await pool.maxWithdraw(lp.address))}`);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("2. the timelock", () => {
    beforeEach(async () => {
      await deploySet(deployer);
      await handOver();
    });

    it("the handover: the timelock owns the four, the Safe owns the timelock, the deployer has nothing left", async () => {
      for (const c of [pm, pool, credit, otc]) {
        expect(await c.owner()).to.equal(tl.target);
        expect(await c.pendingOwner()).to.equal(ethers.ZeroAddress);
      }
      expect(await tl.owner()).to.equal(safe.address);
      expect(await tl.pendingOwner()).to.equal(ethers.ZeroAddress);
      expect(await tl.DELAY()).to.equal(WAIT);
      // two constants in two contracts: the shorter one is the real notice, so they are kept equal
      expect(await pm.SIGNER_WAIT()).to.equal(await tl.DELAY());
      expect([await tl.prices(), await tl.pool(), await tl.credit(), await tl.otc()]).to.deep.equal([pm.target, pool.target, credit.target, otc.target]);
      await expect(pool.connect(deployer).pause()).to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount");
      await expect(pm.connect(deployer).setKeeperSigner(evil.address)).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
      await expect(now_(pool, "pause", [], deployer)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
      await expect(later(pm, "setUsdToken", [usdc.target], deployer)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
      // the Safe itself is not the owner of the four: its only way in is the timelock
      await expect(pool.connect(safe).pause()).to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount");
      await expect(pm.connect(safe).configureToken(hype.target, cfg(hfeed.target))).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
      await expect(tl.connect(safe).renounceOwnership()).to.be.revertedWithCustomError(tl, "NoRenounce");
    });

    it("the instant list is exactly the list in the plan: every owner function of the four contracts is classified", async () => {
      const ALWAYS = 1n, OFF_ONLY = 2n, LOWER_ONLY = 3n, CAP_ONLY = 4n, WAITS = 0n;
      const expected = [
        [pm, { acceptOwnership: ALWAYS, disableToken: WAITS, setKeeperSigner: ALWAYS, setKeeperMaxAge: ALWAYS, setRouteB: ALWAYS, setKeeperAlone: ALWAYS, setFeedOff: ALWAYS,
               configureToken: WAITS, configurePegged: WAITS, setUsdToken: WAITS, transferOwnership: WAITS, renounceOwnership: WAITS }],
        [pool, { acceptOwnership: ALWAYS, pause: ALWAYS, unpause: ALWAYS, disableMarket: ALWAYS, setLiquidationsPaused: ALWAYS, reallocate: ALWAYS, setCurve: WAITS, setReserve: WAITS,
                 setMinDebt: WAITS, setKeeper: ALWAYS, impairMarket: ALWAYS, setMarket: CAP_ONLY, transferOwnership: WAITS, renounceOwnership: WAITS }],
        [credit, { acceptOwnership: ALWAYS, pause: ALWAYS, unpause: ALWAYS, setAllowedTokens: OFF_ONLY, setThresholdToken: LOWER_ONLY, setFee: WAITS, setInterestFee: WAITS,
                   setMinPrincipal: ALWAYS, setCaps: ALWAYS, transferOwnership: WAITS, renounceOwnership: WAITS }],
        [otc, { acceptOwnership: ALWAYS, pause: ALWAYS, unpause: ALWAYS, setAllowedTokens: OFF_ONLY, setFee: WAITS, transferOwnership: WAITS, renounceOwnership: WAITS }],
      ];
      let instantCount = 0;
      for (const [c, rules] of expected) {
        for (const [fn, rule] of Object.entries(rules)) {
          expect(await tl.instantRule(c.target, c.interface.getFunction(fn).selector), `${fn}`).to.equal(rule);
          if (rule !== WAITS) instantCount++;
        }
        // nothing else of the contract is on the list: every other function it has waits
        for (const f of c.interface.fragments.filter((x) => x.type === "function")) {
          if (!(f.name in rules)) expect(await tl.instantRule(c.target, f.selector), `${f.name}`).to.equal(WAITS);
        }
      }
      expect(instantCount).to.equal(6 + 9 + 7 + 4);
      // a selector that is instant on one contract is not instant on another (the Pool has no setFee; the OTC no setKeeper)
      expect(await tl.instantRule(otc.target, pool.interface.getFunction("setKeeper").selector)).to.equal(WAITS);
      expect(await tl.instantRule(pm.target, pool.interface.getFunction("pause").selector)).to.equal(WAITS);
      expect(await tl.instantRule(anyone.address, pool.interface.getFunction("pause").selector)).to.equal(WAITS);
    });

    it("the reviewer's scenario is refused: listing a token, its feed and its market cannot be done at once", async () => {
      const fake = await (await ethers.getContractFactory("MockERC20")).connect(safe).deploy("Fake", "FAKE", 18);
      const fakeFeed = await (await ethers.getContractFactory("MockFeed")).connect(safe).deploy(8, f8(1_000_000));
      await now_(pm, "setKeeperSigner", [evil.address]); // the signer is instant, as scoped
      for (const [c, fn, args] of [
        [pm, "configureToken", [fake.target, cfg(fakeFeed.target)]],
        [pm, "configureToken", [hype.target, cfg(fakeFeed.target)]], // a new feed for a listed token
        [pm, "configurePegged", [fake.target, 18, 200, ethers.ZeroAddress, 0]],
        [pm, "setUsdToken", [usdc.target]],
        [pool, "setMarket", [fake.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6)]],
        [pool, "setMarket", [hype.target, 8900, 9000, 8800, 9100, 600, u(100_000, 6)]], // higher limits on a listed market
        [credit, "setAllowedTokens", [[fake.target], true]],
        [otc, "setAllowedTokens", [[fake.target], true]],
        [credit, "setThresholdToken", [hype.target, 9500]],
      ]) {
        await expect(now_(c, fn, args), fn).to.be.revertedWithCustomError(tl, "NotInstant");
        await expect(run(c, fn, args), fn).to.be.revertedWithCustomError(tl, "NotScheduled");
      }
      expect(await pm.isEnabled(fake.target)).to.equal(false);
      expect(await usdc.balanceOf(pool.target)).to.equal(u(80_000, 6));
    });

    it("a scheduled listing is public for 24 hours, during which an LP can leave; then it runs, once", async () => {
      const fake = await (await ethers.getContractFactory("MockERC20")).connect(safe).deploy("Fake", "FAKE", 18);
      const fakeFeed = await (await ethers.getContractFactory("MockFeed")).connect(safe).deploy(8, f8(1_000_000));
      const a = [pm, "configureToken", [fake.target, cfg(fakeFeed.target)]];
      const b = [pool, "setMarket", [fake.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6)]];
      const t0 = (await time.latest()) + 1;
      await time.setNextBlockTimestamp(t0);
      const id = await tl.idOf(pm.target, call(...a));
      await expect(later(...a)).to.emit(tl, "Scheduled").withArgs(id, pm.target, call(...a), t0 + WAIT);
      await later(...b);
      await expect(later(...a)).to.be.revertedWithCustomError(tl, "AlreadyScheduled");
      expect(await tl.readyAt(id)).to.equal(t0 + WAIT);
      // one second early is early
      await time.setNextBlockTimestamp(t0 + WAIT - 1);
      await expect(run(...a)).to.be.revertedWithCustomError(tl, "NotReady").withArgs(t0 + WAIT);
      // the 24 hours are the LP's: all the free USDC can leave before the listing exists
      const out = await pool.maxWithdraw(lp.address);
      expect(out).to.be.closeTo(u(80_000, 6), u(20, 6));
      await pool.connect(lp).withdraw(out, lp.address, lp.address);
      expect(await usdc.balanceOf(pool.target)).to.be.lt(u(20, 6));
      // from 24 hours on it runs, in the order sent, once
      await time.setNextBlockTimestamp(t0 + WAIT + 60);
      await fakeFeed.set(f8(1_000_000)); // a feed must have a fresh answer when it is listed
      await ufeed.set(f8(1));
      await expect(run(...a)).to.emit(tl, "Executed").and.to.emit(pm, "TokenConfigured");
      await run(...b);
      expect(await pm.isEnabled(fake.target)).to.equal(true);
      await expect(run(...a)).to.be.revertedWithCustomError(tl, "NotScheduled");
      expect(await tl.readyAt(id)).to.equal(0);
    });

    it("a scheduled call can be cancelled at once, expires 14 days after it became ready, and can be sent again", async () => {
      const a = [pm, "setUsdToken", [usdc.target]];
      const id = await tl.idOf(pm.target, call(...a));
      await later(...a);
      await expect(tl.connect(anyone).cancel(id)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
      await expect(tl.connect(safe).cancel(id)).to.emit(tl, "Cancelled").withArgs(id);
      await expect(tl.connect(safe).cancel(id)).to.be.revertedWithCustomError(tl, "NotScheduled");
      await time.increase(WAIT + 1);
      await expect(run(...a)).to.be.revertedWithCustomError(tl, "NotScheduled");
      // expiry
      await later(...a);
      const at = await tl.readyAt(id);
      await time.setNextBlockTimestamp(at + 14n * 86400n + 1n);
      await expect(run(...a)).to.be.revertedWithCustomError(tl, "Expired");
      await later(...a); // an expired entry does not block a new one
      expect(await tl.readyAt(id)).to.be.gt(at);
      await time.increase(WAIT);
      await refreshFeeds();
      await expect(run(...a)).to.emit(pm, "UsdTokenSet");
    });

    it("moving one of the four to another owner waits 24 hours too, so the timelock cannot be taken out at once", async () => {
      for (const c of [pm, pool, credit, otc]) {
        await expect(now_(c, "transferOwnership", [evil.address])).to.be.revertedWithCustomError(tl, "NotInstant");
        await expect(now_(c, "renounceOwnership")).to.be.revertedWithCustomError(tl, "NotInstant");
      }
      await later(pool, "transferOwnership", [anyone.address]);
      await time.increase(WAIT - 5);
      await expect(run(pool, "transferOwnership", [anyone.address])).to.be.revertedWithCustomError(tl, "NotReady");
      await time.increase(10);
      await run(pool, "transferOwnership", [anyone.address]);
      expect(await pool.owner()).to.equal(tl.target); // two steps: still the timelock's until the new owner accepts
      await pool.connect(anyone).acceptOwnership();
      expect(await pool.owner()).to.equal(anyone.address);
      // giving ownership up stays impossible, on any path
      await later(pm, "renounceOwnership");
      await time.increase(WAIT + 1);
      await expect(run(pm, "renounceOwnership")).to.be.revertedWithCustomError(pm, "NoRenounce");
    });

    it("the Safe can hand the timelock to a new Safe at once (two steps); the new owner is under the same 24 hours", async () => {
      await tl.connect(safe).transferOwnership(anyone.address);
      expect(await tl.owner()).to.equal(safe.address);
      await tl.connect(anyone).acceptOwnership();
      await expect(now_(pool, "pause")).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
      await expect(now_(pm, "setUsdToken", [usdc.target], anyone)).to.be.revertedWithCustomError(tl, "NotInstant");
      await now_(pool, "pause", [], anyone);
      expect(await pool.paused()).to.equal(true);
    });

    it("instant: pause and unpause of the three, delisting, switches, keeper settings, Credit's smallest loan and caps", async () => {
      for (const c of [pool, credit, otc]) {
        await expect(now_(c, "pause")).to.emit(tl, "Instant").withArgs(c.target, call(c, "pause", []));
        expect(await c.paused()).to.equal(true);
        await now_(c, "unpause");
        expect(await c.paused()).to.equal(false);
      }
      // PriceModule
      await now_(pm, "setFeedOff", [hype.target, true]);
      expect(await pm.feedOff(hype.target)).to.equal(true);
      await now_(pm, "setFeedOff", [hype.target, false]);
      await now_(pm, "setRouteB", [hype.target, false]);
      await now_(pm, "setRouteB", [hype.target, true]);
      await now_(pm, "setKeeperAlone", [hype.target, false]);
      await now_(pm, "setKeeperAlone", [hype.target, true]);
      await now_(pm, "setKeeperMaxAge", [30]);
      expect(await pm.keeperMaxAge()).to.equal(30);
      await now_(pm, "setKeeperSigner", [anyone.address]);
      expect(await pm.keeperSigner()).to.equal(anyone.address);
      // Pool
      await now_(pool, "setLiquidationsPaused", [hype.target, true]);
      await now_(pool, "setLiquidationsPaused", [hype.target, false]);
      await now_(pool, "reallocate", [hype.target, ethers.ZeroAddress, u(10_000, 6)]);
      await now_(pool, "reallocate", [ethers.ZeroAddress, hype.target, u(9_000, 6)]);
      await now_(pool, "setKeeper", [keeper.address, feeTo.address]);
      expect(await tl.isInstant(pool.target, call(pool, "impairMarket", [hype.target]))).to.equal(true);
      // Credit and the OTC: delist, lower, fees, minimums, caps
      await now_(credit, "setThresholdToken", [hype.target, 7000]);
      expect(await credit.maxThresholdBps(hype.target)).to.equal(7000);
      await now_(credit, "setThresholdToken", [hype.target, 0]);
      await now_(credit, "setAllowedTokens", [[hype.target], false]);
      await now_(credit, "setMinPrincipal", [usdc.target, u(10, 6)]);
      await now_(credit, "setCaps", [usdc.target, u(5_000, 6), u(20_000, 6)]);
      await now_(otc, "setAllowedTokens", [[hype.target, usdc.target], false]);
      // delisting in the Pool, last: it stops the market. Ending the token's price waits (the switches stop it at once)
      await now_(pool, "disableMarket", [hype.target]);
      await expect(now_(pm, "disableToken", [hype.target])).to.be.revertedWithCustomError(tl, "NotInstant");
      expect(await pm.isEnabled(hype.target)).to.equal(true);
      // and the way back waits: a delisted token or market is listed again only through the 24 hours
      await expect(now_(pm, "configureToken", [hype.target, cfg(hfeed.target)])).to.be.revertedWithCustomError(tl, "NotInstant");
      await expect(now_(pool, "setMarket", [hype.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6)])).to.be.revertedWithCustomError(tl, "NotInstant");
      await expect(now_(credit, "setAllowedTokens", [[hype.target], true])).to.be.revertedWithCustomError(tl, "NotInstant");
    });

    it("what borrowers pay and lenders earn waits 24 hours: rate curve, reserve, smallest debt, Credit's two fees, the OTC fee, and ending a price", async () => {
      const calls = [
        [pool, "setCurve", [{ baseBps: 100, kinkRateBps: 800, maxRateBps: 5000, kinkUtilBps: 8000 }]],
        [pool, "setReserve", [1000, 5000, feeTo.address]],
        [pool, "setMinDebt", [u(5, 6)]],
        [credit, "setFee", [50, feeTo.address]],
        [credit, "setInterestFee", [500]],
        [otc, "setFee", [20, feeTo.address]],
        [pm, "disableToken", [hype.target]],
      ];
      for (const [c, fn, args] of calls) {
        expect(await tl.isInstant(c.target, call(c, fn, args)), fn).to.equal(false);
        await expect(now_(c, fn, args), fn).to.be.revertedWithCustomError(tl, "NotInstant");
        await expect(later(c, fn, args), fn).to.emit(tl, "Scheduled");
      }
      const feeBefore = await credit.interestFeeBps();
      await time.increase(WAIT - 60);
      for (const [c, fn, args] of calls) await expect(run(c, fn, args), fn).to.be.revertedWithCustomError(tl, "NotReady");
      expect(await credit.interestFeeBps()).to.equal(feeBefore);
      expect(await pm.isEnabled(hype.target)).to.equal(true);
      await time.increase(61);
      for (const [c, fn, args] of calls) await expect(run(c, fn, args), fn).to.emit(tl, "Executed");
      expect(await credit.interestFeeBps()).to.equal(500);
      expect(await pool.minDebt()).to.equal(u(5, 6));
      expect(await pm.isEnabled(hype.target)).to.equal(false);
    });

    it("the cap of a listed market is instant, up or down; any other change to a market waits", async () => {
      const cur = [7500, 8000, 7000, 8500, 600];
      await now_(pool, "setMarket", [hype.target, ...cur, u(250_000, 6)]);
      expect((await pool.markets(hype.target)).cap).to.equal(u(250_000, 6));
      await now_(pool, "setMarket", [hype.target, ...cur, u(50_000, 6)]);
      expect((await pool.markets(hype.target)).cap).to.equal(u(50_000, 6));
      // one limit or the bonus changed, with or without the cap: it waits
      for (let i = 0; i < cur.length; i++) {
        for (const step of [1, -1]) {
          const args = cur.slice();
          args[i] += step;
          for (const cap of [u(50_000, 6), u(60_000, 6)]) {
            expect(await tl.isInstant(pool.target, call(pool, "setMarket", [hype.target, ...args, cap])), `argument ${i + 2} ${step}`).to.equal(false);
          }
        }
      }
      await expect(now_(pool, "setMarket", [hype.target, 7600, 8000, 7000, 8500, 600, u(50_000, 6)])).to.be.revertedWithCustomError(tl, "NotInstant");
      // a market that is not listed, or was delisted, comes (back) only through the 24 hours, same numbers or not
      expect(await tl.isInstant(pool.target, call(pool, "setMarket", [usdc.target, ...cur, 1]))).to.equal(false);
      expect(await tl.isInstant(pool.target, call(pool, "setMarket", [anyone.address, ...cur, 1]))).to.equal(false);
      expect(await tl.isInstant(pool.target, call(pool, "setMarket", [ethers.ZeroAddress, 0, 0, 0, 0, 0, 1]))).to.equal(false);
      await now_(pool, "disableMarket", [hype.target]);
      await expect(now_(pool, "setMarket", [hype.target, ...cur, u(50_000, 6)])).to.be.revertedWithCustomError(tl, "NotInstant");
      // short calldata is not read as a cap change
      const d = call(pool, "setMarket", [hype.target, ...cur, 1]);
      expect(await tl.isInstant(pool.target, d.slice(0, d.length - 2))).to.equal(false);
    });

    it("the argument rules: allowing and raising wait, and the instant path cannot be reached with odd calldata", async () => {
      // a threshold limit: only strictly lower is instant
      await expect(now_(credit, "setThresholdToken", [hype.target, 8000])).to.be.revertedWithCustomError(tl, "NotInstant");
      await expect(now_(credit, "setThresholdToken", [hype.target, 8001])).to.be.revertedWithCustomError(tl, "NotInstant");
      await now_(credit, "setThresholdToken", [hype.target, 7999]);
      await expect(now_(credit, "setThresholdToken", [hype.target, 8000])).to.be.revertedWithCustomError(tl, "NotInstant");
      // a token with no limit cannot get one at once
      await expect(now_(credit, "setThresholdToken", [usdc.target, 1])).to.be.revertedWithCustomError(tl, "NotInstant");
      // the bool of setAllowedTokens: anything but a clean false waits
      const allow = call(credit, "setAllowedTokens", [[hype.target], true]);
      const odd = allow.slice(0, 2 + 8 + 64) + "02".padStart(64, "0") + allow.slice(2 + 8 + 128);
      expect(await tl.isInstant(credit.target, allow)).to.equal(false);
      expect(await tl.isInstant(credit.target, odd)).to.equal(false);
      expect(await tl.isInstant(credit.target, call(credit, "setAllowedTokens", [[hype.target], false]))).to.equal(true);
      // short or empty calldata is never instant, and an address with dirty high bits is not read as a token
      const lower = call(credit, "setThresholdToken", [hype.target, 1]);
      expect(await tl.isInstant(credit.target, lower)).to.equal(true);
      expect(await tl.isInstant(credit.target, lower.slice(0, 2 + 8 + 64))).to.equal(false);
      expect(await tl.isInstant(credit.target, "0x")).to.equal(false);
      expect(await tl.isInstant(credit.target, lower.slice(0, 10) + "01" + lower.slice(12))).to.equal(false);
      await expect(tl.connect(safe).instant(pool.target, "0x")).to.be.revertedWithCustomError(tl, "NotInstant");
      await expect(tl.connect(safe).schedule(pool.target, "0x")).to.be.revertedWithCustomError(tl, "BadConfig");
      // an instant selector with extra bytes appended is still that call: the target decodes the same arguments
      await tl.connect(safe).instant(pool.target, call(pool, "pause", []) + "00".repeat(32));
      expect(await pool.paused()).to.equal(true);
    });

    it("only the owner uses the timelock, and a call the target refuses fails with the target's reason", async () => {
      const d = call(pool, "pause", []);
      for (const who of [anyone, deployer, evil, keeper]) {
        await expect(tl.connect(who).instant(pool.target, d)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
        await expect(tl.connect(who).schedule(pool.target, d)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
        await expect(tl.connect(who).execute(pool.target, d)).to.be.revertedWithCustomError(tl, "OwnableUnauthorizedAccount");
      }
      await expect(now_(credit, "setCaps", [hype.target, 1, 1])).to.be.reverted; // the target's own refusal comes through
      await expect(now_(pm, "setKeeperMaxAge", [61])).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(now_(pool, "impairMarket", [hype.target])).to.be.reverted; // the token is neither frozen nor short
      // a scheduled call that fails stays scheduled and can be run again
      await later(pool, "setMarket", [usdc.target, 7500, 8000, 7000, 8500, 600, 1]);
      await time.increase(WAIT + 1);
      await expect(run(pool, "setMarket", [usdc.target, 7500, 8000, 7000, 8500, 600, 1])).to.be.reverted;
      expect(await tl.readyAt(await tl.idOf(pool.target, call(pool, "setMarket", [usdc.target, 7500, 8000, 7000, 8500, 600, 1])))).to.be.gt(0);
      // the timelock holds nothing and takes no ETH
      await expect(safe.sendTransaction({ to: tl.target, value: 1 })).to.be.reverted;
    });

    it("the Pool, Credit and the OTC work as before under the timelock (borrow, repay, liquidate, a paused Pool still repays)", async () => {
      await pool.connect(bob).borrow(hype.target, u(1_000, 6), bob.address, await fresh(keeper, hype.target, 40), NO_PRICE);
      await now_(pool, "pause");
      await pool.connect(bob).repay(hype.target, u(1_000, 6), bob.address);
      await now_(pool, "unpause");
      await hfeed.set(f8(24)); // 21,000 against 24,000: 87.5%
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(5_000, 6), await fresh(keeper, hype.target, 24), NO_PRICE)).to.emit(pool, "Liquidated");
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("3. the signer stays instant: what a Safe that is not the team's can do at once with its own signer", () => {
    beforeEach(async () => {
      await deploySet(deployer);
      await handOver();
      await now_(pm, "setKeeperSigner", [evil.address]);
    });

    it("while RedStone answers: no over-borrow, no liquidation of a healthy loan, at most 5.26% more collateral to a Credit lender on a liquidation that is due, nothing more in the Pool", async () => {
      // opens: collateral is valued at min(K, F). 100 WHYPE at F $40 borrow at most 3,000 USDC, whatever K says
      await pool.connect(evil).supplyCollateral(hype.target, u(100), evil.address);
      await expect(pool.connect(evil).borrow(hype.target, u(3_001, 6), evil.address, await fresh(evil, hype.target, 1_000_000), NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(evil).borrow(hype.target, u(2_999, 6), evil.address, await fresh(evil, hype.target, 1_000_000), NO_PRICE);
      // the old signer's prices are refused, so nobody else opens while the wrong signer is set
      await expect(pool.connect(bob).borrow(hype.target, u(1, 6), bob.address, await fresh(keeper, hype.target, 40), NO_PRICE)).to.be.revertedWithCustomError(pm, "BadKeeperSignature");
      // liquidations: the trigger is max(K, F). Bob (50%) and carol (65%) are healthy at F $40, whatever K says
      await expect(pool.connect(evil).liquidate(hype.target, bob.address, ethers.MaxUint256, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
      await expect(credit.connect(evil).liquidate(loanId, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(credit, "Healthy");
      // a Credit liquidation that is due (F $32: carol's 7,800 USDC on 300 WHYPE is at 81%): the lender's share is
      // counted at the lower of K and F, but at no less than 95% of the higher one, so a pushed-down K adds 5.26% at most
      await hfeed.set(f8(32));
      const lenderGets = async (usd) => {
        const snap = await ethers.provider.send("evm_snapshot", []);
        const rc = await (await credit.connect(evil).liquidate(loanId, await fresh(evil, hype.target, usd), NO_PRICE)).wait();
        const ev = rc.logs.map((l) => { try { return credit.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "LoanLiquidated");
        await ethers.provider.send("evm_revert", [snap]);
        return ev.args.toLender;
      };
      const fair = await lenderGets(32);
      const low = await lenderGets(0.01);
      const extraBps = ((low - fair) * 10_000n) / fair;
      expect(extraBps).to.be.gte(525n).and.lte(527n); // 1 / 0.95 - 1
      // a Pool liquidation that is due (F $24: bob at 83.3%): the Pool seizes at the trigger price max(K, F), so a
      // pushed-down K adds nothing
      await hfeed.set(f8(24));
      const snap = await ethers.provider.send("evm_snapshot", []);
      const honest = await pool.connect(evil).liquidate.staticCall(hype.target, bob.address, u(5_000, 6), await fresh(evil, hype.target, 24), NO_PRICE);
      await ethers.provider.send("evm_revert", [snap]);
      const pushed = await pool.connect(evil).liquidate.staticCall(hype.target, bob.address, u(5_000, 6), await fresh(evil, hype.target, 0.01), NO_PRICE);
      expect(pushed.repaid).to.equal(honest.repaid);
      expect(pushed.seized).to.equal(honest.seized);
      console.log(`        F valid, Credit liquidation due: the lender gets ${fmt(fair, 18)} WHYPE at an honest K, ${fmt(low, 18)} at K = $0.01 (+${Number(extraBps) / 100}%)`);
      console.log(`        F valid, Pool liquidation due: ${fmt(honest.seized, 18)} WHYPE for ${fmt(honest.repaid)} USDC at an honest K and the same at K = $0.01`);
    });

    it("while RedStone answers: its signer can hold liquidations back (like a pause), until the signer is set back", async () => {
      await hfeed.set(f8(24)); // bob is due
      // a heartbeat with a high K: the collateral is valued no lower than the newest keeper price on chain
      await pm.connect(evil).heartbeat(hype.target, await fresh(evil, hype.target, 1_000));
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(5_000, 6), await fresh(keeper, hype.target, 24), NO_PRICE)).to.be.revertedWithCustomError(pm, "BadKeeperSignature");
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(5_000, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      // the team's answer is one instant call: the signer back
      await now_(pm, "setKeeperSigner", [keeper.address]);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(5_000, 6), await fresh(keeper, hype.target, 24), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    const seize = async () => {
      const lpBefore = await pool.totalAssets();
      const whype = await hype.balanceOf(evil.address);
      const paid = await usdc.balanceOf(evil.address);
      const k = await fresh(evil, hype.target, 0.01);
      await pool.connect(evil).liquidate(hype.target, bob.address, ethers.MaxUint256, k, NO_PRICE);
      return {
        seized: (await hype.balanceOf(evil.address)) - whype,
        paid: paid - (await usdc.balanceOf(evil.address)),
        lpLoss: lpBefore - (await pool.totalAssets()),
        left: (await pool.positions(hype.target, bob.address)).collateral,
      };
    };

    if (process.env.NO_SIGNER_WAIT) {
      it("WITHOUT the signer rule: own signer + feed off prices alone and takes a healthy loan's collateral at once", async () => {
        await now_(pm, "setFeedOff", [hype.target, true]);
        const r = await seize();
        expect(r.left).to.equal(0);
        expect(r.seized).to.equal(u(1000));
        console.log(`        without the signer rule, at once: ${fmt(r.seized, 18)} WHYPE (worth $40,000) taken for ${fmt(r.paid)} USDC; LPs written down by ${fmt(r.lpLoss)} USDC`);
      });
      return;
    }

    it("RedStone switched off + own signer: the new signer does not price alone for 24 hours, in the Pool or in Credit", async () => {
      await now_(pm, "setFeedOff", [hype.target, true]);
      expect(await pm.keeperAlone(hype.target)).to.equal(true);
      await expect(pool.connect(evil).liquidate(hype.target, bob.address, ethers.MaxUint256, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await expect(credit.connect(evil).liquidate(loanId, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      // the other ways to make F invalid at once give the same answer: USDC's price off, the token's own feed dead
      await now_(pm, "setFeedOff", [hype.target, false]);
      await hfeed.setBroken(true);
      await expect(pool.connect(evil).liquidate(hype.target, bob.address, ethers.MaxUint256, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await hfeed.setBroken(false);
      // setting the signer again (to anything) starts the 24 hours again
      const since = await pm.keeperSignerSince();
      await time.increase(WAIT - 3600);
      await now_(pm, "setKeeperSigner", [anyone.address]);
      expect(await pm.keeperSignerSince()).to.be.gt(since);
      // nothing moved
      expect((await pool.positions(hype.target, bob.address)).collateral).to.equal(u(1000));
      expect((await credit.getLoan(loanId)).status).to.equal(1);
    });

    it("the 24 hours are the notice: if nobody reacts, after them the signer prices alone (what the rule holds back)", async () => {
      await now_(pm, "setFeedOff", [hype.target, true]);
      const since = Number(await pm.keeperSignerSince());
      await time.setNextBlockTimestamp(since + WAIT - 2);
      await ufeed.set(f8(1));
      await expect(pool.connect(evil).liquidate(hype.target, bob.address, ethers.MaxUint256, await fresh(evil, hype.target, 0.01), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await time.setNextBlockTimestamp(since + WAIT);
      await ufeed.set(f8(1));
      const r = await seize();
      expect(r.left).to.equal(0);
      console.log(`        after 24 hours with no reaction: ${fmt(r.seized, 18)} WHYPE (worth $40,000) taken for ${fmt(r.paid)} USDC; LPs written down by ${fmt(r.lpLoss)} USDC`);
    });

    it("the reaction inside the 24 hours: borrowers repay and LPs withdraw while the Pool is paused or not", async () => {
      await now_(pm, "setFeedOff", [hype.target, true]);
      await now_(pool, "pause");
      const d = await pool.debtOf(hype.target, bob.address);
      await pool.connect(bob).repay(hype.target, d + u(1, 6), bob.address);
      // with no debt, the collateral leaves without a price
      await pool.connect(bob).withdrawCollateral(hype.target, u(1000), bob.address, NO_PRICE, NO_PRICE);
      expect((await pool.positions(hype.target, bob.address)).collateral).to.equal(0);
      const out = await pool.maxWithdraw(lp.address);
      expect(out).to.be.closeTo(u(100_000, 6), u(50, 6));
      await pool.connect(lp).withdraw(out, lp.address, lp.address);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe("4. the signer rule for the team", () => {
    beforeEach(async () => {
      await deploySet(deployer);
      await handOver();
    });

    it("the signer set at deployment prices alone from the start: the answer to a RedStone outage is unchanged", async () => {
      expect(await pm.keeperSignerSince()).to.equal(0);
      await now_(pm, "setFeedOff", [hype.target, true]);
      // K alone at $24: bob at 83.3% is liquidated at once
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(5_000, 6), await fresh(keeper, hype.target, 24), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    it("the cost: for 24 hours after the team changes the signer, a WHYPE liquidation waits while RedStone is off or down", async () => {
      await now_(pm, "setKeeperSigner", [anyone.address]);
      const since = Number(await pm.keeperSignerSince());
      // RedStone answering: nothing changes, liquidations run at max(K, F)
      await hfeed.set(f8(24));
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(1_000, 6), await fresh(anyone, hype.target, 24), NO_PRICE)).to.emit(pool, "Liquidated");
      // RedStone off: it waits
      await now_(pm, "setFeedOff", [hype.target, true]);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(1_000, 6), await fresh(anyone, hype.target, 24), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
      await time.setNextBlockTimestamp(since + WAIT);
      await ufeed.set(f8(1));
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(1_000, 6), await fresh(anyone, hype.target, 24), NO_PRICE)).to.emit(pool, "Liquidated");
    });
  });
});
