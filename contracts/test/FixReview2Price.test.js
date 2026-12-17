// Zero Cool fix review of audit 3 (commit cd3ee5b6), ZC-M-30: a liquidation carried a keeper price from before a
// rebound after the keeper's heartbeat had put the rebound price on chain. The scenario is the finding's, at the
// deployed WHYPE settings. Two closures are tested: the bound in PriceModule (for the next deployment), and the
// setting keeperMaxAge = 15 s on the deployed contracts.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };

describe("Fix review 2, ZC-M-30: a liquidation is not priced under a newer keeper price that is on chain", () => {
  let pm, pool, credit, hype, usdc, other, hfeed, ufeed, ofeed, owner, lp, bob, carol, lender, liq, keeper, feeTo, T0, loanId;

  const sign = async (token, usd, ts) => {
    const price = u(usd);
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts]));
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  /** The next transaction is mined `s` seconds after the fall. */
  const at = (s) => time.setNextBlockTimestamp(T0 + s);

  beforeEach(async () => {
    [owner, lp, bob, carol, lender, liq, keeper, feeTo] = await ethers.getSigners();
    const Tk = await ethers.getContractFactory("MockERC20");
    const Feed = await ethers.getContractFactory("MockFeed");
    hype = await Tk.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await Tk.deploy("USD Coin", "USDC", 6);
    other = await Tk.deploy("Other", "OTH", 18);
    hfeed = await Feed.deploy(8, f8(42));
    ufeed = await Feed.deploy(8, f8(1));
    ofeed = await Feed.deploy(8, f8(10));
    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 200, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    const cfg = (feed) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed, feedMaxAge: 22_200 });
    await pm.configureToken(hype.target, cfg(hfeed.target));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);
    await pm.configureToken(other.target, cfg(ofeed.target));
    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 600, u(100_000, 6));
    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([usdc.target, hype.target], true);
    await credit.setThresholdToken(hype.target, 8000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    for (const s of [lp, bob, carol, lender, liq]) {
      await usdc.mint(s.address, u(1_000_000, 6));
      await hype.mint(s.address, u(100_000));
      for (const c of [pool, credit]) for (const t of [usdc, hype]) await t.connect(s).approve(c.target, ethers.MaxUint256);
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
    // the finding's positions, opened at $42: 3,000 WHYPE and 94,200 USDC (78.5% at $40), and a Credit loan of
    // 7,800 USDC on 250 WHYPE at level 80% (78% at $40)
    let now = (await time.latest()) + 10;
    await time.setNextBlockTimestamp(now);
    await pool.connect(bob).supplyCollateral(hype.target, u(3000), bob.address);
    await pool.connect(bob).borrow(hype.target, u(94_200, 6), bob.address, await sign(hype.target, 42, now), NO_PRICE);
    const terms = { loanToken: usdc.target, collToken: hype.target, principal: u(7_800, 6), collateral: u(250), aprBps: 500, duration: 30 * 86400, thresholdBps: 8000, bonusBps: 500 };
    await credit.connect(carol).createOffer(false, terms, ethers.ZeroAddress, (await time.latest()) + 3600, false); // carol borrows
    const k = await sign(hype.target, 42, await time.latest());
    await credit.connect(lender).take(1, terms.principal, k, NO_PRICE);
    loanId = await credit.loanCount();
    // the market sits at $40, then falls 25% to $30 at T0
    await hfeed.set(f8(40));
    T0 = (await time.latest()) + 100;
    await time.setNextBlockTimestamp(T0 - 20);
    await pm.heartbeat(hype.target, await sign(hype.target, 40, T0 - 21));
  });

  /** The finding's timeline: $30 signed at 15 s (heartbeat 16 s), $40 signed at 35 s (heartbeat 36 s), F shows $30 from 36 s. */
  const dipAndRebound = async () => {
    const drop = await sign(hype.target, 30, T0 + 15);
    await at(16);
    await pm.heartbeat(hype.target, drop);
    const back = await sign(hype.target, 40, T0 + 35);
    await at(36);
    await pm.heartbeat(hype.target, back);
    await at(37);
    await hfeed.set(f8(30)); // RedStone's late push of the drop
    return { drop, back };
  };

  it("the finding: at 40 s the $30 signature no longer liquidates a position that is healthy at the $40 heartbeat", async () => {
    const { drop, back } = await dipAndRebound();
    expect(await pm.lastKeeperPrice(hype.target)).to.equal(u(40));
    // the Pool: trigger and seizure are priced at max(K, newest keeper price, F) = $40
    const [pa, , paLow] = await pm.getLiquidationPrices(hype.target, usdc.target, drop, NO_PRICE, { blockTag: "pending" }).catch(() => [0n, 0n, 0n]);
    await at(40);
    await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, drop, NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
    await at(41);
    await expect(credit.connect(liq).liquidate(loanId, drop, NO_PRICE)).to.be.revertedWithCustomError(credit, "Healthy");
    // with the newest signature the answer is the same: the position is healthy at $40
    await at(42);
    await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, back, NO_PRICE)).to.be.revertedWithCustomError(pool, "Healthy");
    const d = await pool.debtOf(hype.target, bob.address);
    expect(d).to.be.gte(u(94_200, 6));
    expect((await credit.getLoan(loanId)).status).to.equal(1);
    void pa, paLow;
  });

  it("the prices: an older signature is valued at the newer heartbeat price on the side that refuses, and paid from it", async () => {
    const { drop, back } = await dipAndRebound();
    await at(40);
    await ufeed.set(f8(1)); // any transaction, to move the clock to 40 s
    let [pa, pb, paLow] = await pm.getLiquidationPrices(hype.target, usdc.target, drop, NO_PRICE);
    expect(pa).to.equal(u(40)); // max($30 signed, $40 on chain, F $30)
    expect(paLow).to.equal(u(38)); // max(min($40, F $30), 95% of the trigger)
    expect(pb).to.equal(u(1));
    // the newest signature gives the same prices: the bound removes nothing a keeper with the newest price had
    [pa, , paLow] = await pm.getLiquidationPrices(hype.target, usdc.target, back, NO_PRICE);
    expect(pa).to.equal(u(40));
    expect(paLow).to.equal(u(38));
    // F invalid and "K alone": the same bound
    await pm.setFeedOff(hype.target, true);
    [pa, , paLow] = await pm.getLiquidationPrices(hype.target, usdc.target, drop, NO_PRICE);
    expect(pa).to.equal(u(40));
    expect(paLow).to.equal(u(40));
  });

  it("a fall that goes on: an older, higher signature is not lowered, and a liquidation with the newest one works as before", async () => {
    // $40 -> $35 signed at 15 s, $33 signed at 35 s (within the 30 s window of the first), F follows to $33
    const first = await sign(hype.target, 35, T0 + 15);
    await at(16);
    await pm.heartbeat(hype.target, first);
    const second = await sign(hype.target, 33, T0 + 35);
    await at(36);
    await pm.heartbeat(hype.target, second);
    await at(37);
    await hfeed.set(f8(33));
    await at(38);
    await ufeed.set(f8(1));
    // the older signature is not valued under itself: max($35, newer $33) = $35, as before the fix
    let [pa] = await pm.getLiquidationPrices(hype.target, usdc.target, first, NO_PRICE);
    expect(pa).to.equal(u(35));
    [pa] = await pm.getLiquidationPrices(hype.target, usdc.target, second, NO_PRICE);
    expect(pa).to.equal(u(33));
    // 94,200 / (3,000 x 33) = 95.2%: liquidatable with the newest signature
    await at(40);
    await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(10_000, 6), second, NO_PRICE)).to.emit(pool, "Liquidated");
    await at(41);
    await expect(credit.connect(lender).liquidate(loanId, second, NO_PRICE)).to.emit(credit, "LoanLiquidated");
  });

  it("nobody can block a due liquidation with a heartbeat: only a newer, higher keeper price changes its price", async () => {
    // the market is at $33 and F with it; the keeper signs $33 every 5 s. A borrower relays each signature at once.
    await at(1);
    await hfeed.set(f8(33));
    const s1 = await sign(hype.target, 33, T0 + 20);
    const s2 = await sign(hype.target, 33.2, T0 + 25); // inside the band, a little higher
    await at(26);
    await pm.connect(bob).heartbeat(hype.target, s2);
    // the liquidator's signature is 5 s older than the relayed one: priced at max($33, $33.2), still liquidatable
    await at(27);
    await expect(pool.connect(liq).liquidate(hype.target, bob.address, u(10_000, 6), s1, NO_PRICE)).to.emit(pool, "Liquidated");
    // an old signature can't be put back on chain over a newer one
    await at(28);
    await pm.connect(bob).heartbeat(hype.target, await sign(hype.target, 40, T0 - 21));
    expect(await pm.lastKeeperPrice(hype.target)).to.equal(u(33.2));
  });

  it("the debt side has the same bound, the other way: an older, higher signature of a debt token is valued at the newer, lower one", async () => {
    // not reachable at the live settings (every debt token is the pegged USDC); read straight from PriceModule
    const oOld = await sign(other.target, 12, T0 + 15);
    const hOld = await sign(hype.target, 40, T0 + 15);
    await at(36);
    await pm.heartbeat(other.target, await sign(other.target, 10, T0 + 35));
    let [, pb] = await pm.getLiquidationPrices(hype.target, other.target, hOld, oOld);
    expect(pb).to.equal(u(10)); // min($12 signed, $10 on chain, F $10)
    await ofeed.set(f8(13));
    [, pb] = await pm.getLiquidationPrices(hype.target, other.target, hOld, oOld);
    expect(pb).to.equal(u(10)); // min(min($12, $10), F $13)
  });

  it("the deployed contracts: with keeperMaxAge at 15 s the $30 signature is too old before the rebound can be signed", async () => {
    await pm.setKeeperMaxAge(15);
    const { drop } = await dipAndRebound();
    // signed at 15 s, it is good for a liquidation until 30 s; the keeper can't sign the rebound before 35 s (a 15 s
    // hold that starts with its first read of the rebound, 20 s or later)
    for (const s of [40, 45]) {
      await at(s);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, drop, NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
    }
    await at(46);
    await expect(credit.connect(liq).liquidate(loanId, drop, NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
  });
});
