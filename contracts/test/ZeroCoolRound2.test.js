// Regression tests for the second Zero Cool report (credit-contracts @ 62e49edb): the medium findings that
// have no test next to the code they change. The high findings and M-03, M-04, M-06, M-08, M-11, M-13, M-16,
// M-17, M-20, M-25 and M-31 are tested in AuditFixes, EquatorCredit, EquatorPool, PriceModuleChained,
// PriceModulePegged, ZeroCoolMediums and ZeroCoolShortfall.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const BPS = 10_000n;
const RAY = 10n ** 27n;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
// tick of a pool that quotes `usd` USDC (6 decimals) for one whole token of `dec` decimals

describe("Zero Cool second report: medium findings", () => {
  let pm, pool, credit, hype, usdc, owner, lp, bob, carol, liq, keeper, feeTo, lender, hfeed, ufeed;
  let hypeUsd, T, Feed;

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
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 22_200, ...o });
  const fund = async (token, signers, amount) => {
    for (const s of signers) {
      await token.mint(s.address, amount);
      for (const c of [pool, credit]) await token.connect(s).approve(c.target, ethers.MaxUint256);
    }
  };
  // list `token` (already deployed) with its own feed at `usd`; returns the feed
  const list = async (token, usd, dec = 18, o = {}) => {
    const f = await Feed.deploy(8, f8(usd));
    await pm.configureToken(token.target, cfg({ decimals: dec, feed: f.target, ...o }));
    return f;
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

  it("M-01: OTC refuses an offer whose buy token has no code", async () => {
    const otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([hype.target, usdc.target], true);
    await hype.connect(bob).approve(otc.target, ethers.MaxUint256);
    const codeless = ethers.Wallet.createRandom().address;
    await expect(otc.connect(bob).createOffer(hype.target, u(100), codeless, u(1), ethers.ZeroAddress, await exp(), true))
      .to.be.revertedWithCustomError(otc, "TokenNotAllowed");
    await otc.setAllowedTokens([codeless], true); // even when the owner allows it by mistake
    await expect(otc.connect(bob).createOffer(hype.target, u(100), codeless, u(1), ethers.ZeroAddress, await exp(), true))
      .to.be.revertedWithCustomError(otc, "UnsupportedToken");
    await otc.connect(bob).createOffer(hype.target, u(100), usdc.target, u(5_000, 6), ethers.ZeroAddress, await exp(), true);
  });

  describe("M-02: a small take on a partial lend offer can't void the takes and counters behind it", () => {
    beforeEach(async () => {
      await credit.setMinPrincipal(usdc.target, u(100, 6));
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), true); // 1,000 USDC, 40 HYPE per 1,000
    });

    it("a take for more than is left takes what is left", async () => {
      await credit.connect(carol).take(1, u(100, 6), NO_PRICE, NO_PRICE); // front-run with the minimum
      const before = await usdc.balanceOf(bob.address);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      const loan = await credit.getLoan(2);
      expect(loan.t.principal).to.equal(u(900, 6));
      expect(loan.t.collateral).to.equal(u(36));
      expect((await usdc.balanceOf(bob.address)) - before).to.equal(u(900, 6));
      expect((await credit.getOffer(1)).open).to.equal(false);
    });

    it("a partial take can't leave less than the minimum behind", async () => {
      await expect(credit.connect(carol).take(1, u(950, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      await expect(credit.connect(carol).take(1, u(50, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      await credit.connect(carol).take(1, u(900, 6), NO_PRICE, NO_PRICE); // leaves exactly the minimum
      await credit.connect(bob).take(1, u(100, 6), NO_PRICE, NO_PRICE);
    });

    it("an offer that does not allow partial takes is still all or nothing", async () => {
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(bob).take(2, u(1_001, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "TooMuch");
      await expect(credit.connect(bob).take(2, u(999, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "PartialNotAllowed");
    });

    it("a match or a counter for part of the offer leaves nothing or at least the minimum, as a take does", async () => {
      // a match that would leave 50 of 1,000 in the lend offer
      await credit.connect(bob).createOffer(false, terms({ principal: u(950, 6), collateral: u(40) }), ethers.ZeroAddress, await exp(), false);
      await expect(credit.matchOffers(1, 2, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "BelowMinimum");
      // a counter that would leave 50
      await expect(credit.connect(bob).proposeCounter(1, terms({ principal: u(950, 6), collateral: u(40) }), await exp())).to.be.revertedWithCustomError(credit, "BelowMinimum");
      // a counter for 500 leaves 500. Then 450 is taken: accepting the counter would leave 50, which goes back to the lender
      await credit.connect(bob).proposeCounter(1, terms({ principal: u(500, 6), collateral: u(25) }), await exp());
      await credit.connect(carol).take(1, u(450, 6), NO_PRICE, NO_PRICE);
      const before = await usdc.balanceOf(lender.address);
      await expect(credit.connect(lender).acceptCounter(1, NO_PRICE, NO_PRICE)).to.emit(credit, "OfferCancelled").withArgs(1, u(50, 6));
      expect((await usdc.balanceOf(lender.address)) - before).to.equal(u(50, 6));
      const o = await credit.getOffer(1);
      expect(o.open).to.equal(false);
      expect(o.remaining).to.equal(0n);
      expect((await credit.getLoan(2)).t.principal).to.equal(u(500, 6));
      expect(await usdc.balanceOf(credit.target)).to.equal(await credit.owed(usdc.target));
      expect(await usdc.balanceOf(credit.target)).to.equal(0n);
    });

    it("a counter for the whole offer settles on what is left, at its own ratio, and refunds the rest", async () => {
      await credit.connect(bob).proposeCounter(1, terms({ collateral: u(50) }), await exp()); // bob escrows 50 HYPE
      await credit.connect(carol).take(1, u(100, 6), NO_PRICE, NO_PRICE);
      const before = await hype.balanceOf(bob.address);
      await credit.connect(lender).acceptCounter(1, NO_PRICE, NO_PRICE);
      const loan = await credit.getLoan(2);
      expect(loan.borrower).to.equal(bob.address);
      expect(loan.t.principal).to.equal(u(900, 6));
      expect(loan.t.collateral).to.equal(u(45));
      expect((await hype.balanceOf(bob.address)) - before).to.equal(u(5));
      // everything Credit holds is owed, nothing more
      expect(await hype.balanceOf(credit.target)).to.equal(await credit.owed(hype.target));
      expect(await usdc.balanceOf(credit.target)).to.equal(await credit.owed(usdc.target));
    });
  });

  it("M-05: a repayment parked in a short token is kept for the lender; the borrower's own escrow can't leave on it", async () => {
    const F = await (await ethers.getContractFactory("FreezeToken")).deploy(6);
    await credit.setAllowedTokens([F.target], true);
    await fund(F, [bob, lender], u(10_000, 6));
    await credit.connect(lender).createOffer(true, terms({ loanToken: F.target }), ethers.ZeroAddress, await exp(), false);
    await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE); // loan 1: bob owes the lender 1,000
    await credit.connect(bob).createOffer(true, terms({ loanToken: F.target }), ethers.ZeroAddress, await exp(), false); // bob's own escrow: 1,000
    await F.claw(credit.target, u(400, 6)); // Credit is short: 600 for 1,000 owed
    await F.freeze(lender.address, true); // the lender's payout will park
    await credit.connect(bob).repay(1);
    expect(await credit.claimable(lender.address, F.target)).to.equal(u(1_000, 6));
    expect(await credit.reserved(F.target)).to.equal(u(1_000, 6));
    // bob's escrow exit would leave 600 for the lender's 1,000: refused
    await expect(credit.connect(bob).cancelOffer(2)).to.be.revertedWithCustomError(credit, "Short").withArgs(F.target);
    await F.freeze(lender.address, false);
    const before = await F.balanceOf(lender.address);
    await credit.connect(lender).withdrawClaimable(F.target);
    expect((await F.balanceOf(lender.address)) - before).to.equal(u(1_000, 6));
    expect(await credit.reserved(F.target)).to.equal(0n);
  });

  it("M-07: a collateral send that debits the Pool less than the amount goes through", async () => {
    const Y = await (await ethers.getContractFactory("YieldOnSendToken")).deploy();
    await list(Y, 2);
    await pool.setMarket(Y.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await fund(Y, [bob], u(1_000));
    await pool.connect(bob).supplyCollateral(Y.target, u(100), bob.address);
    await Y.setYield(u(5)); // every send adds 5 to the sender: the Pool is debited 45 for a send of 50
    const before = await Y.balanceOf(bob.address);
    await pool.connect(bob).withdrawCollateral(Y.target, u(50), bob.address, NO_PRICE, NO_PRICE);
    expect((await Y.balanceOf(bob.address)) - before).to.equal(u(50));
    expect((await pool.positions(Y.target, bob.address)).collateral).to.equal(u(50));
    expect(await Y.balanceOf(pool.target)).to.equal(u(55));
  });

  describe("M-09: a token whose balance can't be read is never both sent and parked", () => {
    let B;
    beforeEach(async () => {
      B = await (await ethers.getContractFactory("BlindToken")).deploy();
      await credit.setAllowedTokens([B.target], true);
      await fund(B, [bob, lender], u(10_000, 6));
      await credit.connect(lender).createOffer(true, terms({ loanToken: B.target }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
    });

    it("unreadable before the send: nothing is sent, the amount is parked once and the token is disallowed", async () => {
      await B.set(true, true, false); // balanceOf too heavy for the limited read; transfer moves funds and returns false
      const before = await B.balanceOf(lender.address);
      await credit.connect(bob).repay(1);
      await B.set(false, false, false);
      expect(await B.balanceOf(lender.address)).to.equal(before); // not sent
      expect(await credit.claimable(lender.address, B.target)).to.equal(u(1_000, 6));
      expect(await B.balanceOf(credit.target)).to.equal(u(1_000, 6));
      expect(await credit.allowedToken(B.target)).to.equal(false);
      await credit.connect(lender).withdrawClaimable(B.target);
      expect((await B.balanceOf(lender.address)) - before).to.equal(u(1_000, 6)); // paid once
      await expect(credit.connect(lender).withdrawClaimable(B.target)).to.be.revertedWithCustomError(credit, "ZeroAmount");
      expect(await B.balanceOf(credit.target)).to.equal(0n);
    });

    it("unreadable after the send: the call reverts, so nothing has moved and nothing is parked", async () => {
      await B.set(false, true, true); // transfer moves funds, returns false and blinds balanceOf
      await expect(credit.connect(bob).repay(1)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
      expect(await credit.claimable(lender.address, B.target)).to.equal(0n);
      expect((await credit.getLoan(1)).status).to.equal(1n); // still active
    });
  });

  describe("M-10: a collateral token that refuses a send does not roll a liquidation back", () => {
    let F;
    beforeEach(async () => {
      F = await (await ethers.getContractFactory("FreezeToken")).deploy(18);
      const fpool = await list(F, 50);
      await pool.setMarket(F.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
      await pool.reallocate(hype.target, F.target, u(20_000, 6));
      await fund(F, [bob, carol], u(1_000));
      await pool.connect(bob).supplyCollateral(F.target, u(100), bob.address);
      await pool.connect(bob).borrow(F.target, u(3_500, 6), bob.address, await sign(F.target, 50), NO_PRICE); // 70%
      await fpool.set(f8(42)); // 83.3%
    });

    it("the seized collateral is parked for the liquidator, the repayment and the debt cut stand", async () => {
      await F.freeze(liq.address, true); // the issuer blocks the liquidator
      const ev = await events(pool.connect(liq).liquidate(F.target, bob.address, ethers.MaxUint256, await sign(F.target, 42), NO_PRICE), pool);
      const l = ev.find((e) => e.name === "Liquidated").args;
      expect(ev.find((e) => e.name === "Parked").args.amount).to.equal(l.seized);
      expect(await pool.claimable(liq.address, F.target)).to.equal(l.seized);
      expect(await pool.debtOf(F.target, bob.address)).to.be.lt(u(3_500, 6));
      // the parked collateral is counted: the market is not short, and nobody else's collateral pays the claim
      await pool.connect(carol).supplyCollateral(F.target, u(10), carol.address);
      await expect(pool.connect(carol).withdrawClaimable(F.target, carol.address, 1)).to.be.reverted;
      await F.freeze(liq.address, false);
      await expect(pool.connect(liq).withdrawClaimable(F.target, liq.address, l.seized + 1n)).to.be.reverted;
      await pool.connect(liq).withdrawClaimable(F.target, liq.address, l.seized);
      expect(await pool.claimable(liq.address, F.target)).to.equal(0n);
      expect(await pool.parked(F.target)).to.equal(0n);
    });

    it("a market whose collateral is frozen in the Pool is impaired by the owner: its loss is booked once", async () => {
      await expect(pool.impairMarket(F.target)).to.be.revertedWithCustomError(pool, "BadConfig"); // the token still moves
      await F.freeze(pool.target, true);
      await expect(pool.connect(bob).impairMarket(F.target)).to.be.revertedWithCustomError(pool, "OwnableUnauthorizedAccount");
      const assets = await pool.totalAssets();
      const ev = await events(pool.impairMarket(F.target), pool);
      const debt = ev.find((e) => e.name === "Impaired").args.debt;
      expect(debt).to.be.gte(u(3_500, 6));
      const bad = ev.find((e) => e.name === "BadDebt").args;
      expect(bad.covered + bad.socialised).to.equal(debt);
      expect(await pool.totalAssets()).to.be.closeTo(assets - bad.socialised, 2n);
      expect(await pool.marketDebt(F.target)).to.equal(0n);
      expect(await pool.impaired(F.target)).to.equal(true);
      // closed for good: no second write-off, no re-listing, no new collateral or borrow
      await expect(pool.impairMarket(F.target)).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.setMarket(F.target, 7500, 8000, 7000, 8500, 500, 1)).to.be.revertedWithCustomError(pool, "BadConfig");
      await expect(pool.connect(carol).supplyCollateral(F.target, u(1), carol.address)).to.be.revertedWithCustomError(pool, "MarketOff");
      // the borrower still owes; what is paid back later goes to the safety fund, not into the share price
      // (ZC-M-33: a deposit placed after the write-off can't take the recovery)
      const mid = await pool.totalAssets();
      const fund = await pool.safetyFund();
      await pool.connect(bob).repay(F.target, u(1_000, 6), bob.address);
      expect(await pool.totalAssets()).to.be.closeTo(mid, 2n);
      expect(await pool.safetyFund()).to.equal(fund + u(1_000, 6));
      // the other market works as before
      await pool.connect(carol).supplyCollateral(hype.target, u(10), carol.address);
      await pool.connect(carol).borrow(hype.target, u(100, 6), carol.address, await kh(), NO_PRICE);
    });
  });

  it("M-12 / M-23 / H-05: threshold loans are lent in a pegged token only", async () => {
    const kntq = await T.deploy("Kinetiq", "KNTQ", 18);
    await list(kntq, 0.5);
    await credit.setAllowedTokens([kntq.target], true);
    await credit.setThresholdToken(kntq.target, 8000);
    await expect(credit.setCaps(hype.target, u(100), u(1_000))).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
    await fund(kntq, [bob], u(1_000_000));
    // WHYPE lent against KNTQ with a liquidation level: refused at the offer
    await expect(
      credit.connect(lender).createOffer(true, terms({ loanToken: hype.target, collToken: kntq.target, principal: u(10), collateral: u(2_000), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, await exp(), false)
    ).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
    // the same pair as a fixed-term loan with no level needs no price and is allowed
    await credit.connect(lender).createOffer(true, terms({ loanToken: hype.target, collToken: kntq.target, principal: u(10), collateral: u(2_000) }), ethers.ZeroAddress, await exp(), false);
    await credit.connect(bob).take(1, u(10), NO_PRICE, NO_PRICE);
  });

  it("M-14 / M-19 / H-04: an open needs a keeper price at most 15 seconds old and is bounded by F", async () => {
    const now = await time.latest();
    const old = await sign(hype.target, 50, now - 20);
    // 20 seconds old: fine for a liquidation, too old for an open
    await pm.getRiskPrices(hype.target, usdc.target, old, NO_PRICE, true);
    await expect(pm.getRiskPrices(hype.target, usdc.target, old, NO_PRICE, false)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
    await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
    await expect(pool.connect(bob).borrow(hype.target, u(3_000, 6), bob.address, old, NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
    // F fell 1.2%; the keeper still says $50: collateral opens at the lower of the two
    await hfeed.set(f8(49.4));
    const [pa] = await pm.getRiskPrices(hype.target, usdc.target, await kh(), NO_PRICE, false);
    expect(pa).to.equal(u(49.4));
    // 100 HYPE at 75%: $3,750 at $50, $3,705 at $49.4
    await expect(pool.connect(bob).borrow(hype.target, u(3_740, 6), bob.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
    await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(), NO_PRICE);
  });

  it("M-15: a parked payout can be withdrawn in parts and to another address", async () => {
    const F = await (await ethers.getContractFactory("FreezeToken")).deploy(6);
    await credit.setAllowedTokens([F.target], true);
    await fund(F, [bob, lender], u(10_000, 6));
    for (const id of [1, 2]) {
      await credit.connect(lender).createOffer(true, terms({ loanToken: F.target }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(id, u(1_000, 6), NO_PRICE, NO_PRICE);
    }
    await F.freeze(lender.address, true); // both payouts park
    await credit.connect(bob).repay(1);
    await credit.connect(bob).repay(2);
    await F.setCap(u(1_500, 6)); // the token caps one transfer under the parked sum
    await expect(credit.connect(lender).withdrawClaimable(F.target)).to.be.reverted;
    await expect(credit.connect(lender).withdrawClaimableTo(F.target, ethers.ZeroAddress, 1)).to.be.revertedWithCustomError(credit, "ZeroAddress");
    await expect(credit.connect(lender).withdrawClaimableTo(F.target, carol.address, u(2_001, 6))).to.be.revertedWithCustomError(credit, "TooMuch");
    await expect(credit.connect(carol).withdrawClaimableTo(F.target, carol.address, 1)).to.be.revertedWithCustomError(credit, "TooMuch");
    // the lender's own address is still frozen: the claim leaves to another one, a part at a time
    await credit.connect(lender).withdrawClaimableTo(F.target, carol.address, u(1_500, 6));
    await credit.connect(lender).withdrawClaimableTo(F.target, carol.address, u(500, 6));
    expect(await F.balanceOf(carol.address)).to.equal(u(2_000, 6));
    expect(await credit.claimable(lender.address, F.target)).to.equal(0n);
    expect(await credit.reserved(F.target)).to.equal(0n);
    expect(await credit.owed(F.target)).to.equal(0n);
  });

  it("M-21: the Pool's asset must be pegged, and stays pegged", async () => {
    const Pool = await ethers.getContractFactory("EquatorPool");
    await expect(Pool.deploy(hype.target, pm.target, owner.address, feeTo.address, keeper.address)).to.be.revertedWithCustomError(Pool, "BadConfig");
    // USDC can't be turned into a market-priced token under the Pool
    await expect(pm.configureToken(usdc.target, cfg({ decimals: 6, feed: hfeed.target }))).to.be.revertedWithCustomError(pm, "BadConfig");
    // so a position is liquidated on the keeper-free route with no price for the asset
    await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
    await pool.connect(bob).borrow(hype.target, u(3_500, 6), bob.address, await kh(), NO_PRICE);
    await setHype(43);
    await pm.heartbeat(hype.target, await kh());
    await time.increase(3 * 60 + 1);
    await pm.armFallback(hype.target);
    await time.increase(2 * 60);
    await setHype(42); // a feed answer given since the arm
    await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, NO_PRICE, NO_PRICE)).to.emit(pool, "Liquidated");
  });

  it("M-22: the borrow rate follows the curve at the real utilisation, not at whole bps", async () => {
    await pool.connect(bob).supplyCollateral(hype.target, u(1_000), bob.address);
    await pool.connect(bob).borrow(hype.target, u(3_333.33, 6), bob.address, await kh(), NO_PRICE);
    const debt = await pool.marketDebt(hype.target);
    const alloc = await pool.marketAllocated(hype.target);
    const c = await pool.curve();
    const uRay = (debt * RAY) / alloc;
    expect((uRay * BPS) % RAY).to.not.equal(0n); // between two whole bps
    const kinkU = (c.kinkUtilBps * RAY) / BPS;
    const kinkR = (c.kinkRateBps * RAY) / BPS;
    const baseR = (c.baseBps * RAY) / BPS;
    const want = baseR + ((kinkR - baseR) * uRay) / kinkU;
    const rate = await pool.borrowRate(hype.target);
    expect(rate).to.be.closeTo(want, 10n ** 12n); // a rounding unit of the debt apart at most
    const bps = await pool.utilisationBps(hype.target);
    expect(rate).to.be.gt(await pool.rateAt(bps)); // the floored reading the accrual used before
    expect(rate).to.be.lt(await pool.rateAt(bps + 1n));
    // and that rate is what accrues: a year at this utilisation
    await time.increase(365 * DAY);
    const grown = await pool.marketDebt(hype.target);
    expect(grown - debt).to.be.gte((debt * rate) / RAY - 2n);
  });

  describe("M-24: collateral with coarse units", () => {
    it("a token whose single unit is worth more than a cent is not listed", async () => {
      const z = await T.deploy("Zero", "ZERO", 0);
      await list(z, 2, 0);
      await expect(pool.setMarket(z.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
    });

    it("a liquidator pays for the whole units it gets, never for a unit the rounding dropped", async () => {
      const c = await T.deploy("Cent", "CENT", 2); // 2 decimals at $0.50: one unit is half a cent
      const cpool = await list(c, 0.5, 2);
      await pool.setMarket(c.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6));
      await pool.reallocate(hype.target, c.target, u(500, 6));
      await fund(c, [bob], 1_000_000n);
      await pool.connect(bob).supplyCollateral(c.target, 10_000n, bob.address); // 100.00 CENT = $50
      await pool.connect(bob).borrow(c.target, u(35, 6), bob.address, await sign(c.target, 0.5), NO_PRICE);
      await cpool.set(f8(0.42));
      const price = (await pm.getRiskPrices(c.target, usdc.target, await sign(c.target, 0.42), NO_PRICE, true))[0];
      const ev = await events(pool.connect(liq).liquidate(c.target, bob.address, ethers.MaxUint256, await sign(c.target, 0.42), NO_PRICE), pool);
      const l = ev.find((e) => e.name === "Liquidated").args;
      expect(l.seized).to.be.gt(0n);
      // repaid x (1 + bonus) is at most the value of the units seized (USD, 18 decimals), up to one rounding unit
      const paidUsd = (l.repaid * 10n ** 12n * (BPS + l.bonusBps)) / BPS;
      const gotUsd = (l.seized * price) / 100n;
      expect(paidUsd).to.be.lte(gotUsd + 10n ** 13n);
      // a budget too small for one unit buys nothing and charges nothing
      await expect(pool.connect(liq).liquidate(c.target, bob.address, 1n, await sign(c.target, 0.42), NO_PRICE)).to.be.reverted;
    });
  });

  it("M-27: the Pool lists at most 30 markets, and LP actions still fit with all of them", async () => {
    const max = Number(await pool.MAX_MARKETS());
    for (let i = Number(await pool.marketCount()); i < max; i++) {
      const t = await T.deploy("T" + i, "T" + i, 18);
      await list(t, 1 + i);
      await pool.setMarket(t.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6));
    }
    const extra = await T.deploy("X", "X", 18);
    await list(extra, 3);
    await expect(pool.setMarket(extra.target, 7500, 8000, 7000, 8500, 500, u(1_000, 6))).to.be.revertedWithCustomError(pool, "BadConfig");
    // a listed market can still be changed
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(2_000_000, 6));
    const d = await (await pool.connect(lp).deposit(u(1_000, 6), lp.address)).wait();
    const w = await (await pool.connect(lp).withdraw(u(1_000, 6), lp.address, lp.address)).wait();
    expect(d.gasUsed).to.be.lt(3_000_000n);
    expect(w.gasUsed).to.be.lt(3_000_000n);
  });

  it("M-28: the smallest debt is set between 1 and 1,000 whole units of the asset", async () => {
    expect(await pool.minDebt()).to.equal(u(1, 6)); // never off, from the deployment on
    await expect(pool.setMinDebt(0)).to.be.revertedWithCustomError(pool, "BadConfig");
    await expect(pool.setMinDebt(u(1, 6) - 1n)).to.be.revertedWithCustomError(pool, "BadConfig");
    await expect(pool.setMinDebt(u(1_000, 6) + 1n)).to.be.revertedWithCustomError(pool, "BadConfig");
    await expect(pool.setMinDebt(u(10))).to.be.revertedWithCustomError(pool, "BadConfig"); // 10 in 18 decimals
    await pool.setMinDebt(u(1_000, 6));
    await pool.setMinDebt(u(10, 6));
    expect(await pool.minDebt()).to.equal(u(10, 6));
  });

  it("M-29 / M-30: the alert band has its bounds, and no price rule reads it", async () => {
    await expect(pm.configureToken(hype.target, cfg({ feed: hfeed.target, maxDeviationBps: 99 }))).to.be.revertedWithCustomError(pm, "BadConfig");
    await expect(pm.configureToken(hype.target, cfg({ feed: hfeed.target, maxDeviationBps: 501 }))).to.be.revertedWithCustomError(pm, "BadConfig");
    // a token on the narrowest band, its sources 3% apart: opens and liquidations go on at their rules
    const mon = await T.deploy("Montra", "MONTRA", 18);
    const mfeed = await list(mon, 1, 18, { maxDeviationBps: 100 });
    await mfeed.set(f8(0.97));
    const k = await sign(mon.target, 1);
    expect((await pm.getRiskPrices(mon.target, usdc.target, k, NO_PRICE, false))[0]).to.equal(u(0.97)); // open: the lower
    const [pa, , pay] = await pm.getLiquidationPrices(mon.target, usdc.target, k, NO_PRICE);
    expect(pa).to.equal(u(1)); // trigger: the higher
    expect(pay).to.equal(u(0.97)); // pay: the lower, inside the 5% floor
    // 10% apart: the pay price stops 5% under the trigger
    await mfeed.set(f8(0.9));
    const [pa2, , pay2] = await pm.getLiquidationPrices(mon.target, usdc.target, await sign(mon.target, 1), NO_PRICE);
    expect(pa2).to.equal(u(1));
    expect(pay2).to.equal(u(0.95));
  });

});
