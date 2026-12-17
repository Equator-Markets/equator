// Fork-only checks for the plan that answers Zero Cool's fix review of audit 3. Nothing here can reach the real
// chain: every call goes to an in-process Hardhat fork of Elysium mainnet (chain 99901).
//
//   FORK_URL=https://rpc.elysium.kinetiq.xyz FORK_BLOCK=<recent block> npx hardhat test test-fork/FixReview2.fork.js
//
// What runs against the contracts that are deployed today (their real bytecode and state, the real tokens and the
// real RedStone feeds):
//   1. the Safe's settings batch of stage 1 (KNTQ is no longer priced, keeperMaxAge 15 s), sent as the Safe;
//   2. after it: the WHYPE market and WHYPE level loans work as before, KNTQ and MONTRA fixed-term loans work, and
//      every priced KNTQ path is closed;
//   3. route B: what "off" does (option 1) and what "on" still does (option 2).
// And against a new deployment on the fork:
//   4. the fixed OTC (stage 2) with the real USDC, WHYPE, KNTQ and MONTRA: every flow, exact amounts, nothing parked.
//
// Two things are changed on the fork and only there: the keeper signer is a test key (set as the Safe), so the test
// can sign the prices the keeper would sign, and the WHYPE feed's code is replaced by a settable one where a test
// needs F to move.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { execFileSync } = require("child_process");
const D = require("../deployments/production.json");

const T = D.tokens;
const NO = { price: 0n, timestamp: 0n, signature: "0x" };
const E = (n) => ethers.parseEther(String(n));
const U = (n) => ethers.parseUnits(String(n), 6);
const coder = ethers.AbiCoder.defaultAbiCoder();
const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function deposit() payable",
  "function decimals() view returns (uint8)",
];
const onFork = () => network.name === "hardhat" && !!network.config.forking?.url;
const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
const mineAt = async (ts) => {
  await network.provider.send("evm_setNextBlockTimestamp", [ts]);
};
const impersonate = async (a) => {
  await network.provider.send("hardhat_impersonateAccount", [a]);
  await network.provider.send("hardhat_setBalance", [a, "0x" + (10n ** 24n).toString(16)]);
  return ethers.getSigner(a);
};

/** Storage keys of `token` that balanceOf(holder) reads and balanceOf(another holder) does not. */
function balanceKeys(token, holder) {
  const keys = (h) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_createAccessList", params: [{ to: token, data: "0x70a08231" + h.slice(2).toLowerCase().padStart(64, "0") }, "latest"] });
    const out = execFileSync("curl", ["-s", "-m", "30", "-X", "POST", network.config.forking.url, "-H", "content-type: application/json", "--data-binary", body], { encoding: "utf8" });
    const list = JSON.parse(out).result.accessList;
    return new Set(list.filter((e) => e.address.toLowerCase() === token.toLowerCase()).flatMap((e) => e.storageKeys));
  };
  const mine = keys(holder);
  const other = keys("0x000000000000000000000000000000000000dEaD");
  return [...mine].filter((k) => !other.has(k));
}
const SLOTS = [...Array.from({ length: 12 }, (_, i) => i), "0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00"];
const known = {};
/** Give `to` `amount` of a real token on the fork: WHYPE by wrapping HYPE, the others by writing the balance. */
async function give(token, to, amount) {
  const t = new ethers.Contract(token, ERC20, ethers.provider);
  if (token.toLowerCase() === T.WHYPE.toLowerCase()) {
    const s = await impersonate(to);
    await (await t.connect(s).deposit({ value: amount })).wait();
    return;
  }
  const write = async (key) => {
    const prev = await network.provider.send("eth_getStorageAt", [token, key, "latest"]);
    const before = await t.balanceOf(to);
    await network.provider.send("hardhat_setStorageAt", [token, key, ethers.toBeHex(BigInt(prev) + amount, 32)]);
    if ((await t.balanceOf(to)) === before + amount) return true;
    await network.provider.send("hardhat_setStorageAt", [token, key, prev]);
    return false;
  };
  const cands = known[token] !== undefined ? [known[token]] : SLOTS;
  for (const s of cands) {
    if (await write(ethers.keccak256(coder.encode(["address", "uint256"], [to, s])))) return void (known[token] = s);
  }
  for (const key of balanceKeys(token, to)) if (await write(key)) return;
  throw new Error("no balance slot found for " + token);
}

describe("Fix review 2 on a fork of Elysium mainnet", function () {
  this.timeout(1_800_000);
  let pm, pool, credit, otcLive, safe, keeper, lp, bob, carol, lender, liq, tok, base, forkBlock;
  const report = [];
  const note = (s) => (report.push(s), console.log("      " + s));

  const sign = async (token, price, ts) => {
    ts = BigInt(ts ?? (await now()));
    const inner = ethers.keccak256(coder.encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 99901, D.priceModule, token, price, ts]));
    return { price: BigInt(price), timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  /** A fresh keeper price for WHYPE at F (so min(K, F) and max(K, F) are both the market), signed for the next block. */
  const whypeAt = async (price) => {
    const ts = (await now()) + 1;
    await mineAt(ts);
    return sign(T.WHYPE, price ?? (await pm.feedPrice(T.WHYPE)), ts);
  };
  /** Replace the WHYPE feed with a settable one (fork only) and set its USD answer so that F is `f` (18 decimals). */
  const plantFeed = async (f) => {
    const feed = D.feeds.WHYPE;
    const planted = await (await ethers.getContractFactory("PlantedFeed")).deploy();
    await network.provider.send("hardhat_setCode", [feed, await ethers.provider.getCode(planted.target)]);
    const p = await ethers.getContractAt("PlantedFeed", feed);
    for (let i = 0; i < 3; i++) await network.provider.send("hardhat_setStorageAt", [feed, ethers.toBeHex(i, 32), ethers.ZeroHash]);
    // F = WHYPE answer / USDC answer: read the USDC answer to set the WHYPE one
    const uf = new ethers.Contract(D.feeds.USDC, ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"], ethers.provider);
    const [, ua] = await uf.latestRoundData();
    await (await p.init(8, (f * BigInt(ua)) / 10n ** 18n)).wait();
    return { set: async (v) => (await p.init(8, (v * BigInt(ua)) / 10n ** 18n)).wait() };
  };
  const batch = async () => {
    // stage 1, in the order of the plan. On chain this is one Safe transaction (a MultiSend of the four calls).
    await (await pool.connect(safe).disableMarket(T.KNTQ)).wait();
    await (await credit.connect(safe).setThresholdToken(T.KNTQ, 0)).wait();
    await (await pm.connect(safe).disableToken(T.KNTQ)).wait();
    await (await pm.connect(safe).setKeeperMaxAge(15)).wait();
  };

  before(async function () {
    if (!onFork()) return this.skip();
    [lp, bob, carol, lender, liq] = await ethers.getSigners();
    pm = await ethers.getContractAt("PriceModule", D.priceModule);
    pool = await ethers.getContractAt("EquatorPool", D.pool);
    credit = await ethers.getContractAt("EquatorCredit", D.credit);
    otcLive = await ethers.getContractAt("EquatorOTC", D.otc);
    tok = (a) => new ethers.Contract(a, ERC20, ethers.provider);
    const b = await ethers.provider.getBlock("latest");
    forkBlock = b.number;
    note(`fork of Elysium at block ${b.number} (${new Date(b.timestamp * 1000).toISOString()}), block gas limit ${b.gasLimit}`);
    note(`live before: Pool totalAssets ${await pool.totalAssets()}, Credit loans ${await credit.loanCount()}, OTC offers ${await otcLive.offerCount()}, keeperMaxAge ${await pm.keeperMaxAge()}`);
    expect(await pool.owner()).to.equal(D.owner);
    safe = await impersonate(D.owner);
    keeper = new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("fix review 2 fork keeper")));
    await (await pm.connect(safe).setKeeperSigner(keeper.address)).wait();
    for (const s of [lp, bob, carol, lender, liq]) {
      await give(T.USDC, s.address, U(500_000));
      await give(T.KNTQ, s.address, E(5_000_000));
      await give(T.MONTRA, s.address, E(50_000_000));
      await give(T.WHYPE, s.address, E(20_000));
      for (const t of [T.USDC, T.WHYPE, T.KNTQ, T.MONTRA]) for (const c of [D.pool, D.credit]) await (await tok(t).connect(s).approve(c, ethers.MaxUint256)).wait();
    }
    base = await network.provider.send("evm_snapshot");
  });
  beforeEach(async function () {
    if (!onFork()) return this.skip();
    await network.provider.send("evm_revert", [base]);
    base = await network.provider.send("evm_snapshot");
  });
  after(() => {
    if (report.length) console.log("\n    REPORT\n    " + report.join("\n    "));
  });

  describe("1. the Safe's settings batch (stage 1)", () => {
    it("goes through as the Safe, and leaves the settings the plan names", async () => {
      await batch();
      expect((await pool.markets(T.KNTQ)).enabled).to.equal(false);
      expect((await pool.markets(T.WHYPE)).enabled).to.equal(true);
      expect(await credit.maxThresholdBps(T.KNTQ)).to.equal(0);
      expect(await credit.maxThresholdBps(T.WHYPE)).to.equal(8000);
      expect(await credit.allowedToken(T.KNTQ)).to.equal(true);
      expect(await pm.isEnabled(T.KNTQ)).to.equal(false);
      expect(await pm.isEnabled(T.WHYPE)).to.equal(true);
      expect(await pm.keeperMaxAge()).to.equal(15);
      expect(await pm.lastKeeperPrice(T.KNTQ)).to.equal(0);
      note("stage 1 batch: 4 calls as the Safe, all accepted");
    });

    it("every priced KNTQ path is closed after it", async () => {
      await batch();
      const k = await sign(T.KNTQ, E("0.17"));
      await expect(pool.connect(bob).supplyCollateral(T.KNTQ, E(1000), bob.address)).to.be.revertedWithCustomError(pool, "MarketOff");
      await expect(pool.connect(bob).borrow(T.KNTQ, U(10), bob.address, k, NO)).to.be.revertedWithCustomError(pool, "MarketOff");
      await expect(pm.heartbeat(T.KNTQ, k)).to.be.revertedWithCustomError(pm, "TokenNotEnabled");
      await expect(pm.feedPrice(T.KNTQ)).to.be.revertedWithCustomError(pm, "TokenNotEnabled");
      await expect(pm.getLiquidationPrices(T.KNTQ, T.USDC, k, NO)).to.be.revertedWithCustomError(pm, "TokenNotEnabled");
      const exp = (await now()) + 3600;
      const level = { loanToken: T.USDC, collToken: T.KNTQ, principal: U(100), collateral: E(2000), aprBps: 1000, duration: 30 * 86400, thresholdBps: 8000, bonusBps: 500 };
      await expect(credit.connect(lender).createOffer(true, level, ethers.ZeroAddress, exp, false)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
      // and the Safe cannot list the Pool market again by mistake while PriceModule has no KNTQ
      await expect(pool.connect(safe).setMarket(T.KNTQ, 7500, 8000, 7000, 8500, 750, U(25_000))).to.be.reverted;
      note("after the batch: KNTQ supply, borrow, heartbeat, feed read, liquidation prices and a KNTQ level offer all revert");
    });
  });

  describe("2. after the batch, everything else works as before", () => {
    it("the Pool: deposits go to the WHYPE market only, a WHYPE borrow opens at 75%, a 14 s old price liquidates and a 16 s old one does not", async () => {
      await batch();
      await (await pool.connect(lp).deposit(U(60_000), lp.address)).wait();
      expect(await pool.marketAllocated(T.WHYPE)).to.equal(U(60_000));
      expect(await pool.marketAllocated(T.KNTQ)).to.equal(0);
      const f = await pm.feedPrice(T.WHYPE);
      await (await pool.connect(bob).supplyCollateral(T.WHYPE, E(100), bob.address)).wait();
      const value = (E(100) * f) / 10n ** 18n / 10n ** 12n; // USDC units
      await expect(pool.connect(bob).borrow(T.WHYPE, (value * 76n) / 100n, bob.address, await whypeAt(), NO)).to.be.reverted;
      const debt = (value * 74n) / 100n;
      await (await pool.connect(bob).borrow(T.WHYPE, debt, bob.address, await whypeAt(), NO)).wait();
      note(`Pool: WHYPE F ${ethers.formatEther(f)}; 100 WHYPE borrowed ${ethers.formatUnits(debt, 6)} USDC (74%); 76% refused`);
      // healthy at the market: no liquidation
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, await whypeAt(), NO)).to.be.revertedWithCustomError(pool, "Healthy");
      // the market falls 12%: F and K both show it
      const low = (f * 88n) / 100n;
      const feed = await plantFeed(low);
      void feed;
      const t0 = (await now()) + 1;
      const k = await sign(T.WHYPE, low, t0);
      await mineAt(t0 + 16);
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, k, NO)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
      const t1 = (await now()) + 1;
      const k2 = await sign(T.WHYPE, low, t1);
      await mineAt(t1 + 14);
      const before = await tok(T.WHYPE).balanceOf(liq.address);
      await (await tok(T.USDC).connect(liq).approve(D.pool, ethers.MaxUint256)).wait();
      await mineAt(t1 + 14);
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, k2, NO)).to.emit(pool, "Liquidated");
      expect(await tok(T.WHYPE).balanceOf(liq.address)).to.be.gt(before);
      // the lender side still exits
      if ((await pool.debtOf(T.WHYPE, bob.address)) > 0n) await (await pool.connect(bob).repay(T.WHYPE, ethers.MaxUint256, bob.address)).wait();
      const max = await pool.maxWithdraw(lp.address);
      await (await pool.connect(lp).withdraw(max, lp.address, lp.address)).wait();
      expect(max).to.be.gte(U(59_999));
      note("Pool after the batch: liquidation with a 14 s old signature works, 16 s old is refused (StaleKeeperPrice); repay and a full LP withdrawal work");
    });

    it("Credit: a WHYPE level loan opens and liquidates; KNTQ and MONTRA fixed-term loans open with no price, repay and default", async () => {
      await batch();
      const f = await pm.feedPrice(T.WHYPE);
      const exp = (await now()) + 86_400;
      // WHYPE level loan at 80%: 10 WHYPE, 70% of its value
      const principal = ((E(10) * f) / 10n ** 30n) * 70n / 100n;
      const level = { loanToken: T.USDC, collToken: T.WHYPE, principal, collateral: E(10), aprBps: 1000, duration: 30 * 86400, thresholdBps: 8000, bonusBps: 500 };
      await (await credit.connect(lender).createOffer(true, level, ethers.ZeroAddress, exp, false)).wait();
      await (await credit.connect(carol).take(await credit.offerCount(), principal, await whypeAt(), NO)).wait();
      const levelLoan = await credit.loanCount();
      // KNTQ and MONTRA: fixed term, no level, no price in any call
      const ids = {};
      for (const [name, coll] of [["KNTQ", E(5000)], ["MONTRA", E(100_000)]]) {
        const terms = { loanToken: T.USDC, collToken: T[name], principal: U(100), collateral: coll, aprBps: 1500, duration: 7 * 86400, thresholdBps: 0, bonusBps: 0 };
        await (await credit.connect(lender).createOffer(true, terms, ethers.ZeroAddress, exp, true)).wait();
        const offer = await credit.offerCount();
        await (await credit.connect(carol).take(offer, U(60), NO, NO)).wait(); // a partial take
        ids[name] = [await credit.loanCount()];
        await (await credit.connect(bob).take(offer, U(40), NO, NO)).wait();
        ids[name].push(await credit.loanCount());
      }
      // a level can't be put on KNTQ or MONTRA
      for (const name of ["KNTQ", "MONTRA"]) {
        const bad = { loanToken: T.USDC, collToken: T[name], principal: U(100), collateral: E(100_000), aprBps: 1500, duration: 7 * 86400, thresholdBps: 6000, bonusBps: 500 };
        await expect(credit.connect(lender).createOffer(true, bad, ethers.ZeroAddress, exp, false)).to.be.revertedWithCustomError(credit, "ThresholdNotAllowed");
        await expect(credit.connect(liq).liquidate(ids[name][0], NO, NO)).to.be.reverted;
      }
      // repay one of each
      for (const name of ["KNTQ", "MONTRA"]) {
        const b0 = await tok(T[name]).balanceOf(carol.address);
        await (await credit.connect(carol).repay(ids[name][0])).wait();
        expect((await tok(T[name]).balanceOf(carol.address)) - b0).to.equal(name === "KNTQ" ? E(3000) : E(60_000));
      }
      // the WHYPE loan: the market falls 15%, the loan is past 80% and anyone liquidates it with a fresh price
      const low = (f * 85n) / 100n;
      await plantFeed(low);
      const l0 = await tok(T.WHYPE).balanceOf(lender.address);
      await expect(credit.connect(liq).liquidate(levelLoan, await whypeAt(low), NO)).to.emit(credit, "LoanLiquidated");
      expect(await tok(T.WHYPE).balanceOf(lender.address)).to.be.gt(l0);
      // the other KNTQ and MONTRA loans run to their end and default to the lender: two calls, no price
      const L = await credit.getLoan(ids.KNTQ[1]);
      await network.provider.send("evm_setNextBlockTimestamp", [Number(L.start) + 7 * 86400 + 4 * 86400 + 60]);
      for (const name of ["KNTQ", "MONTRA"]) await (await credit.connect(lender).claimDefault(ids[name][1])).wait();
      await network.provider.send("evm_increaseTime", [72 * 3600 + 60]); // DEFAULT_NOTICE
      for (const name of ["KNTQ", "MONTRA"]) {
        const b0 = await tok(T[name]).balanceOf(lender.address);
        await (await credit.connect(lender).claimDefault(ids[name][1])).wait();
        expect((await tok(T[name]).balanceOf(lender.address)) - b0).to.equal(name === "KNTQ" ? E(2000) : E(40_000));
      }
      for (const t of [T.USDC, T.WHYPE, T.KNTQ, T.MONTRA]) expect(await credit.owed(t)).to.equal(0);
      note("Credit after the batch: WHYPE level loan opened and liquidated; KNTQ and MONTRA fixed-term loans opened (partial takes), repaid and defaulted with no price; a level on KNTQ or MONTRA is refused; Credit owes 0 at the end");
    });
  });

  describe("3. route B", () => {
    const open = async () => {
      await (await pool.connect(lp).deposit(U(60_000), lp.address)).wait();
      const f = await pm.feedPrice(T.WHYPE);
      await (await pool.connect(bob).supplyCollateral(T.WHYPE, E(100), bob.address)).wait();
      await (await pool.connect(bob).borrow(T.WHYPE, ((E(100) * f) / 10n ** 30n) * 74n / 100n, bob.address, await whypeAt(), NO)).wait();
      return f;
    };
    it("option 2 (route B stays on): after 3 minutes of keeper silence and the 2 minute arm, a position past its level is liquidated at F with no keeper price", async () => {
      await batch();
      const f = await open();
      const feed = await plantFeed(f);
      const t = await now();
      await mineAt(t + 185);
      await (await pm.connect(liq).armFallback(T.WHYPE)).wait();
      await mineAt(t + 185 + 100);
      await (await pm.connect(liq).armFallback(T.WHYPE)).wait();
      await mineAt(t + 185 + 125);
      await feed.set((f * 85n) / 100n); // an answer after the arm
      expect(await pm.fallbackAllowed(T.WHYPE)).to.equal(true);
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, NO, NO)).to.emit(pool, "Liquidated");
      note("route B on: keeper silent 3 min + arm 2 min, then a liquidation with no keeper price at F goes through");
    });
    it("option 1 (route B off): the arm is refused and nothing liquidates WHYPE without a keeper price; with one it works as before", async () => {
      await batch();
      await (await pm.connect(safe).setRouteB(T.WHYPE, false)).wait();
      const f = await open();
      await plantFeed((f * 85n) / 100n);
      const t = await now();
      await mineAt(t + 600);
      await expect(pm.connect(liq).armFallback(T.WHYPE)).to.be.revertedWithCustomError(pm, "BadConfig");
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, NO, NO)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
      await expect(pool.connect(liq).liquidate(T.WHYPE, bob.address, ethers.MaxUint256, await whypeAt((f * 85n) / 100n), NO)).to.emit(pool, "Liquidated");
      note("route B off: armFallback reverts, a liquidation with no keeper price reverts NotEnoughSources for as long as the keeper is silent; with a keeper price it works");
    });
  });

  describe("4. the fixed OTC (stage 2) with the real tokens", () => {
    it("every pair of USDC, WHYPE, KNTQ and MONTRA: create, partial fill, fill, cancel, counter, accept, withdraw; exact amounts, nothing parked, nothing left", async () => {
      const [owner] = await ethers.getSigners();
      const otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
      await (await otc.setAllowedTokens([T.USDC, T.WHYPE, T.KNTQ, T.MONTRA], true)).wait();
      await (await otc.setFee(25, D.feeRecipient)).wait();
      const amt = { USDC: U(1000), WHYPE: E(10), KNTQ: E(5000), MONTRA: E(100_000) };
      for (const s of [bob, carol, liq]) for (const t of Object.values(T)) await (await tok(t).connect(s).approve(otc.target, ethers.MaxUint256)).wait();
      const names = ["USDC", "WHYPE", "KNTQ", "MONTRA"];
      const bal = async (who) => Object.fromEntries(await Promise.all(names.map(async (n) => [n, await tok(T[n]).balanceOf(who)])));
      let gasNew = 0n, flows = 0;
      for (const sell of names) for (const buy of names) {
        if (sell === buy) continue;
        const exp = (await now()) + 3600;
        const b0 = await bal(bob.address), c0 = await bal(carol.address), f0 = await bal(D.feeRecipient);
        // an offer filled in two parts
        let rc = await (await otc.connect(bob).createOffer(T[sell], amt[sell], T[buy], amt[buy], ethers.ZeroAddress, exp, true)).wait();
        gasNew += rc.gasUsed;
        let id = await otc.offerCount();
        rc = await (await otc.connect(carol).fill(id, amt[sell] / 4n)).wait();
        gasNew += rc.gasUsed;
        await (await otc.connect(carol).fill(id, amt[sell])).wait(); // takes what is left
        // an offer cancelled
        await (await otc.connect(bob).createOffer(T[sell], amt[sell], T[buy], amt[buy], ethers.ZeroAddress, exp, false)).wait();
        id = await otc.offerCount();
        // a counter on it that is withdrawn, and one that is accepted
        await (await otc.connect(carol).proposeCounter(id, amt[sell], amt[buy] / 2n, exp)).wait();
        await (await otc.connect(carol).withdrawCounter(await otc.counterCount())).wait();
        await (await otc.connect(liq).proposeCounter(id, amt[sell], (amt[buy] * 9n) / 10n, exp)).wait();
        await (await otc.connect(bob).acceptCounter(await otc.counterCount())).wait();
        await (await otc.connect(bob).createOffer(T[sell], amt[sell], T[buy], amt[buy], ethers.ZeroAddress, exp, false)).wait();
        await (await otc.connect(bob).cancel(await otc.offerCount())).wait();
        flows++;
        const b1 = await bal(bob.address), c1 = await bal(carol.address), f1 = await bal(D.feeRecipient);
        // bob sold 2 x amt[sell]; carol bought 1 x amt[sell] and paid exactly amt[buy]
        expect(b0[sell] - b1[sell]).to.equal(2n * amt[sell]);
        expect(c0[buy] - c1[buy]).to.equal(amt[buy]);
        const fee = f1[buy] - f0[buy] + (f1[sell] - f0[sell]);
        expect(fee).to.be.gt(0);
        for (const n of names) {
          expect(await otc.owed(T[n])).to.equal(0);
          expect(await tok(T[n]).balanceOf(otc.target)).to.equal(0);
          for (const s of [bob, carol, liq]) expect(await otc.claimable(s.address, T[n])).to.equal(0);
        }
      }
      // the same first two calls on the OTC that is live today, for the gas difference
      for (const s of [bob, carol]) for (const t of [T.USDC, T.WHYPE]) await (await tok(t).connect(s).approve(D.otc, ethers.MaxUint256)).wait();
      const exp = (await now()) + 3600;
      const r1 = await (await otcLive.connect(bob).createOffer(T.WHYPE, amt.WHYPE, T.USDC, amt.USDC, ethers.ZeroAddress, exp, true)).wait();
      const r2 = await (await otcLive.connect(carol).fill(await otcLive.offerCount(), amt.WHYPE / 4n)).wait();
      const n1 = await (await otc.connect(bob).createOffer(T.WHYPE, amt.WHYPE, T.USDC, amt.USDC, ethers.ZeroAddress, exp, true)).wait();
      const n2 = await (await otc.connect(carol).fill(await otc.offerCount(), amt.WHYPE / 4n)).wait();
      note(`fixed OTC with real tokens: ${flows} token pairs, each with create, two fills, a withdrawn counter, an accepted counter and a cancel: exact amounts, nothing parked, 0 left in the OTC`);
      note(`gas, WHYPE for USDC: create ${r1.gasUsed} live, ${n1.gasUsed} fixed; fill ${r2.gasUsed} live, ${n2.gasUsed} fixed`);
      void gasNew;
    });
  });

  describe("5. numbers the plan quotes", () => {
    it("the gas of one Pool borrow against the block gas limit (ZC-M-42: can one block hold 10,001 Borrowed logs?)", async () => {
      await (await pool.connect(lp).deposit(U(60_000), lp.address)).wait();
      const f = await pm.feedPrice(T.WHYPE);
      await (await pool.connect(bob).supplyCollateral(T.WHYPE, E(100), bob.address)).wait();
      await (await pool.connect(bob).borrow(T.WHYPE, ((E(100) * f) / 10n ** 30n) / 2n, bob.address, await whypeAt(), NO)).wait();
      const rc = await (await pool.connect(bob).borrow(T.WHYPE, 1n, bob.address, await whypeAt(), NO)).wait();
      // Elysium's own limit, from its ArbGasInfo precompile (getGasAccountingParams), read from the real chain on
      // 16 December 2026: 7,000,000 gas a second, 32,000,000 gas a block and a transaction
      const limit = 32_000_000n;
      note(`a 1-unit Pool borrow costs ${rc.gasUsed} gas on the fork (execution only); Elysium's block gas limit is ${limit}: at most ${limit / rc.gasUsed} such borrows fit one block, far under the 10,000 logs one eth_getLogs answer may hold`);
      void forkBlock;
    });
  });
});
