// Read-only check of a production deploy on Elysium (deployments/production.json). Sends nothing.
//   npx hardhat run scripts/production-check.js --network elysium              before the Safe accepts
//   ACCEPTED=1 npx hardhat run scripts/production-check.js --network elysium   after the Safe's acceptance batch
//   KEEPER=0x.. FEE_RECIPIENT=0x.. must be given (as for the deploy script): the check compares them with what was
//   deployed. The tokens, the two RedStone feeds and the Safe are constants below. Nothing that is expected is taken
//   from production.json, which the deploy run itself wrote (review of plan version 4): that file only says
//   where to look. Each contract's creation transaction is compared with this checkout's creation code and the
//   expected constructor arguments, because the deployed code does not show what a constructor wrote.
// The four contracts are owned by the timelock from the deploy on. The timelock: before the Safe accepts, owner = the
// deployer and pendingOwner = the Safe; after, owner = the Safe and no pending owner.
// It checks the code against this checkout's build, every setting the deploy makes, every owner action since the
// deployment, and that the replaced set is paused and holds nothing.
//
// The set this checks (fix review of audit 3): WHYPE is the only priced token besides USDC, with route B and "K
// alone" on; KNTQ and MONTRA are priced nowhere, have no Pool market and no Credit level, and stay on the Credit and
// OTC lists; keeperMaxAge is 15 s (ZC-M-30) and a route B answer is good for 120 s (ZC-M-36).
//
// Owner actions: the deployer owns all four contracts until it hands them to the timelock, and the timelock until
// the Safe accepts it; token lists and PriceModule entries are mappings, which can't be listed. Every owner function
// emits an event, and so does every call through the timelock (Scheduled, Executed, Cancelled, Instant), so the
// events of the five contracts since `startBlock` are compared, in order, with what the deploy script does. One call
// more shows here, and so does a call left scheduled in the timelock.
const fs = require("fs");
const path = require("path");
const { ethers, artifacts } = require("hardhat");

// events that only the owner (or the constructor, or an ownership hand-over) can cause; anything else is a user's
const OWNER_EVENTS = {
  PriceModule: ["TokenConfigured", "TokenDisabled", "TokenPegged", "UsdTokenSet", "RouteBSet", "KeeperAloneSet", "FeedOffSet", "KeeperSignerSet", "KeeperMaxAgeSet"],
  EquatorCredit: ["FeeUpdated", "InterestFeeUpdated", "TokenAllowed", "ThresholdTokenSet", "CapsSet", "MinPrincipalSet", "Paused", "Unpaused"],
  EquatorPool: ["MarketSet", "CurveSet", "ReserveSet", "KeeperSet", "LiquidationsPausedSet", "MinDebtSet", "Impaired", "Paused", "Unpaused"],
  EquatorOTC: ["FeeUpdated", "TokenAllowed", "Paused", "Unpaused"],
  OwnerTimelock: ["Scheduled", "Executed", "Cancelled", "Instant"],
};
const OWNERSHIP = ["OwnershipTransferStarted", "OwnershipTransferred"];
// What the deployment must name. None of it is taken from deployments/production.json, which the deploy run itself
// wrote: the tokens, the RedStone push feeds and the Safe are fixed here, and the keeper signer and the fee
// recipient are given by whoever runs the check (KEEPER, FEE_RECIPIENT, as for the deploy script).
const EXPECT = {
  tokens: {
    USDC: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
    WHYPE: "0xba876237b0f021a6c6d852d6c26e107997cc5e81",
    KNTQ: "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0",
    MONTRA: "0x063f7cc5339f92a5fd7baf3d22233044fda1f327",
  },
  feeds: { USDC: "0x2FbeCf9CbaE5eD176751671669d28970E17F884F", WHYPE: "0xC77ebe5af6Dc3f5183f26779aE25124393963Aa7" },
  safe: "0xCA194075e37Dd89dab0ac11a7adc569cd05855Ec",
  // RedStone's KNTQ feed: no contract is given it; the check reads it once, to value the smallest KNTQ loan
  kntqFeed: "0x42b86EB78E7c7cCc78068Ebcc148328b59B71ba2",
};

/** `quiet`: print nothing and only return the list of what is wrong (prod-rehearsal.js tries the check on wrong sets). */
async function main({ accepted = process.env.ACCEPTED === "1", quiet = false } = {}) {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "production.json"), "utf8"));
  const T = Object.fromEntries(Object.entries(d.tokens).map(([k, v]) => [k, ethers.getAddress(v)]));
  const bad = [];
  const say = (line) => quiet || console.log(line);
  const eq = (a, b, what) => {
    const ok = typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
    say(`${ok ? "ok " : "BAD"} ${what}: ${a}${ok ? "" : ` (want ${b})`}`);
    if (!ok) bad.push(what);
  };
  if (!d.timelock) {
    say("BAD no timelock in production.json");
    return ["timelock"];
  }
  // production.json against what is known beforehand
  for (const k of Object.keys(EXPECT.tokens)) eq(d.tokens?.[k] ?? "", EXPECT.tokens[k], `production.json names the ${k} token`);
  eq(Object.keys(d.tokens ?? {}).length, 4, "production.json names four tokens");
  for (const k of Object.keys(EXPECT.feeds)) eq(d.feeds?.[k] ?? "", EXPECT.feeds[k], `production.json names RedStone's ${k} feed`);
  eq(d.owner ?? "", EXPECT.safe, "production.json names the Safe as owner");
  for (const [env, key, what] of [["KEEPER", "keeper", "keeper signer"], ["FEE_RECIPIENT", "feeRecipient", "fee recipient"]]) {
    if (process.env[env]) eq(d[key] ?? "", process.env[env], `production.json names the ${what} given as ${env}`);
    else {
      say(`BAD ${env} not given: the ${what} in production.json (${d[key]}) was compared with nothing`);
      bad.push(`${env} not given`);
    }
  }
  const set = [["PriceModule", d.priceModule], ["EquatorCredit", d.credit], ["EquatorPool", d.pool], ["EquatorOTC", d.otc], ["OwnerTimelock", d.timelock]];
  const c = {};
  for (const [name, a] of set) {
    c[name] = await ethers.getContractAt(name, a);
    const code = await ethers.provider.getCode(a);
    const art = await artifacts.readArtifact(name);
    // the metadata hash at the end of the runtime code pins the source and settings it was built from
    const tail = (x) => x.slice(-106);
    eq(tail(code), tail(art.deployedBytecode), `${name} code matches this checkout's build`);
    // The runtime code says nothing about what the constructor wrote (the timelock's instant list, a balance, a
    // claim), and its metadata hash can be copied onto other code. So the creation transaction itself is compared:
    // this checkout's creation code followed by the expected constructor arguments, creating this address.
    {
      const args = {
        PriceModule: [d.deployer, d.keeper],
        EquatorCredit: [d.deployer, d.priceModule],
        EquatorPool: [T.USDC, d.priceModule, d.deployer, d.feeRecipient, d.keeper],
        EquatorOTC: [d.deployer],
        OwnerTimelock: [d.deployer, d.priceModule, d.pool, d.credit, d.otc],
      }[name];
      const hash = d.deployTx?.[name];
      const tx = hash ? await ethers.provider.getTransaction(hash) : null;
      const rc = hash ? await ethers.provider.getTransactionReceipt(hash) : null;
      const want = art.bytecode + c[name].interface.encodeDeploy(args).slice(2);
      const ok = !!tx && !!rc && rc.status === 1 && tx.to === null && (rc.contractAddress ?? "").toLowerCase() === a.toLowerCase()
        && tx.from.toLowerCase() === d.deployer.toLowerCase() && tx.data.toLowerCase() === want.toLowerCase();
      say(`${ok ? "ok " : "BAD"} ${name} was created by ${hash ?? "(no transaction recorded)"} from this checkout's creation code and the expected arguments`);
      if (!ok) bad.push(`${name} creation code`);
    }
    if (name === "OwnerTimelock") {
      eq(await c[name].owner(), accepted ? d.owner : d.deployer, `${name} owner`);
      eq(await c[name].pendingOwner(), accepted ? ethers.ZeroAddress : d.owner, `${name} pending owner`);
    } else {
      eq(await c[name].owner(), d.timelock, `${name} owner is the timelock`);
      eq(await c[name].pendingOwner(), ethers.ZeroAddress, `${name} pending owner`);
    }
    if (c[name].paused) eq(await c[name].paused(), false, `${name} not paused`);
  }
  const { PriceModule: pm, EquatorCredit: credit, EquatorPool: pool, EquatorOTC: otc, OwnerTimelock: tl } = c;
  // the timelock: 24 hours, built for these four, nothing scheduled (its events are compared below), and the two
  // ends of its list: a pause is instant, a listing waits
  eq(await tl.DELAY(), 86400n, "timelock delay (s)");
  eq(await tl.GRACE(), 1209600n, "timelock grace (s)");
  eq(await tl.prices(), d.priceModule, "timelock PriceModule");
  eq(await tl.pool(), d.pool, "timelock Pool");
  eq(await tl.credit(), d.credit, "timelock Credit");
  eq(await tl.otc(), d.otc, "timelock OTC");
  eq(await tl.isInstant(d.pool, pool.interface.encodeFunctionData("pause")), true, "timelock: Pool pause is instant");
  eq(!(await tl.isInstant(d.priceModule, pm.interface.encodeFunctionData("setUsdToken", [T.USDC]))), true, "timelock: a price setting waits");
  eq(!(await tl.isInstant(d.pool, pool.interface.encodeFunctionData("transferOwnership", [d.owner]))), true, "timelock: moving the Pool to another owner waits");
  // two constants in two contracts: the shorter one is the real notice, so they must be equal
  eq(await pm.SIGNER_WAIT(), await tl.DELAY(), "PriceModule's signer wait equals the timelock delay");
  // the whole instant list: every function of the four ABIs, read from the deployed timelock (0 = waits 24 hours)
  {
    const RULES = {
      PriceModule: { acceptOwnership: 1, setKeeperSigner: 1, setKeeperMaxAge: 1, setRouteB: 1, setKeeperAlone: 1, setFeedOff: 1 },
      EquatorPool: { acceptOwnership: 1, pause: 1, unpause: 1, setMarket: 4, disableMarket: 1, setLiquidationsPaused: 1, reallocate: 1,
        setKeeper: 1, impairMarket: 1 },
      EquatorCredit: { acceptOwnership: 1, pause: 1, unpause: 1, setAllowedTokens: 2, setThresholdToken: 3,
        setMinPrincipal: 1, setCaps: 1 },
      EquatorOTC: { acceptOwnership: 1, pause: 1, unpause: 1, setAllowedTokens: 2 },
    };
    let n = 0, wrong = [];
    for (const [name, a] of set.slice(0, 4)) {
      for (const f of c[name].interface.fragments.filter((x) => x.type === "function")) {
        const got = Number(await tl.instantRule(a, f.selector));
        const exp = RULES[name][f.name] ?? 0;
        if (exp) n++;
        if (got !== exp) wrong.push(`${name}.${f.name} is ${got}, want ${exp}`);
      }
    }
    eq(n, 26, "timelock: instant entries in the four ABIs");
    say(`${wrong.length ? "BAD" : "ok "} timelock: every function of the four contracts has the rule of the plan's table${wrong.length ? `: ${wrong.join("; ")}` : ""}`);
    if (wrong.length) bad.push("timelock instant list");
  }
  eq(await pm.keeperSignerSince(), 0n, "time of a keeper signer change since the deployment (0: none)");
  // PriceModule
  eq(await pm.keeperSigner(), d.keeper, "keeper signer");
  eq(await pm.usdToken(), T.USDC, "USD token");
  eq(await pm.pegged(T.USDC), true, "USDC pegged");
  {
    const cfg = await pm.config(T.WHYPE);
    eq(cfg.feed, d.feeds.WHYPE, "WHYPE feed");
    eq(BigInt(cfg.maxDeviationBps), 150n, "WHYPE band bps");
    eq(BigInt(cfg.feedMaxAge), 22200n, "WHYPE feed max age");
    eq(await pm.routeB(T.WHYPE), true, "WHYPE route B");
    eq(await pm.keeperAlone(T.WHYPE), true, "WHYPE K alone");
    eq(await pm.feedOff(T.WHYPE), false, "WHYPE feed off");
    const f = await pm.feedPrice(T.WHYPE);
    say(`    WHYPE F now ${ethers.formatEther(f)} USDC`);
    if (f === 0n) bad.push("WHYPE F");
  }
  const usdcCfg = await pm.config(T.USDC);
  eq(usdcCfg.feed, d.feeds.USDC, "USDC feed");
  eq(BigInt(usdcCfg.maxDeviationBps), 200n, "USDC depeg band bps");
  eq(BigInt(usdcCfg.feedMaxAge), 25200n, "USDC feed max age");
  // not a failure: until the keeper signs for this PriceModule, anybody can arm route B (3 minutes after the listing)
  say(`    WHYPE route B is ${(await pm.fallbackAllowed(T.WHYPE)) ? "open (armed by somebody while no keeper price was sent)" : "closed"}`);
  // fix review ZC-M-32, ZC-M-33: KNTQ is priced nowhere, like MONTRA. ZC-M-30 and ZC-M-36: the two ages
  for (const k of ["KNTQ", "MONTRA"]) eq(await pm.isEnabled(T[k]), false, `${k} priced in PriceModule`);
  eq(await pm.keeperMaxAge(), 15n, "keeperMaxAge (s)");
  eq(await pm.ROUTE_B_MAX_AGE(), 120n, "route B answer age (s)");
  // Credit
  eq(await credit.maxThresholdBps(T.WHYPE), 8000n, "Credit WHYPE level");
  eq(await credit.maxThresholdBps(T.KNTQ), 0n, "Credit KNTQ level");
  eq(await credit.maxThresholdBps(T.MONTRA), 0n, "Credit MONTRA level");
  for (const k of ["USDC", "WHYPE", "KNTQ", "MONTRA"]) eq(await credit.allowedToken(T[k]), true, `Credit allows ${k}`);
  eq(await credit.perLoanCap(T.USDC), 10000n * 10n ** 6n, "Credit per-loan cap");
  eq(await credit.totalCap(T.USDC), 50000n * 10n ** 6n, "Credit total cap");
  eq(await credit.minPrincipal(T.USDC), 10n * 10n ** 6n, "Credit USDC minimum");
  // The smallest WHYPE and KNTQ loans are sized at deploy from a price (about 10 USDC), and the event comparison
  // accepts any number for them. So their value is checked here, at RedStone's answers now: 5 to 20 USDC.
  {
    const feedAbi = ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"];
    const usd = async (a) => {
      const f = new ethers.Contract(a, feedAbi, ethers.provider);
      return Number((await f.latestRoundData())[1]) / 10 ** Number(await f.decimals());
    };
    for (const [k, feed] of [["WHYPE", EXPECT.feeds.WHYPE], ["KNTQ", EXPECT.kntqFeed]]) {
      const m = await credit.minPrincipal(T[k]);
      const v = Number(ethers.formatUnits(m, 18)) * (await usd(feed));
      eq(v >= 5 && v <= 20, true, `Credit smallest ${k} loan (${ethers.formatUnits(m, 18)}) is worth 5 to 20 USD (${v.toFixed(2)})`);
    }
    eq(await credit.minPrincipal(T.MONTRA), 1000n * 10n ** 18n, "Credit smallest MONTRA loan");
  }
  eq(await credit.interestFeeBps(), 1000n, "Credit interest fee bps");
  eq(await credit.feeRecipient(), d.feeRecipient, "Credit fee recipient");
  eq(await credit.prices(), d.priceModule, "Credit reads this PriceModule");
  // Pool: one market, WHYPE
  eq(await pool.marketCount(), 1n, "Pool market count");
  eq(await pool.marketList(0), T.WHYPE, "Pool market 0");
  {
    const m = await pool.markets(T.WHYPE);
    eq(m.enabled, true, "Pool WHYPE enabled");
    eq(m.bonusBps, 600n, "Pool WHYPE bonus");
    eq(m.cap, 100000n * 10n ** 6n, "Pool WHYPE cap");
    eq(await pool.liquidationsPaused(T.WHYPE), false, "Pool WHYPE liquidations paused");
  }
  for (const k of ["KNTQ", "MONTRA"]) eq((await pool.markets(T[k])).enabled, false, `Pool ${k} market`);
  eq(await pool.minDebt(), 10n * 10n ** 6n, "Pool min debt");
  eq(await pool.keeper(), d.keeper, "Pool keeper");
  eq(await pool.feeRecipient(), d.feeRecipient, "Pool fee recipient");
  eq(await pool.prices(), d.priceModule, "Pool reads this PriceModule");
  // a deposit is anybody's to make and can't be undone by the team: what must be zero is debt, which needs a price
  // signed by the keeper named above
  eq(await pool.totalDebt(), 0n, "Pool has no debt");
  say(`    Pool assets ${ethers.formatUnits(await pool.totalAssets(), 6)} USDC`);
  // OTC
  eq(await otc.feeBps(), 25n, "OTC fee bps");
  eq(await otc.feeRecipient(), d.feeRecipient, "OTC fee recipient");
  for (const k of ["USDC", "WHYPE", "KNTQ", "MONTRA"]) eq(await otc.allowedToken(T[k]), true, `OTC allows ${k}`);

  // every owner action since the deployment, in order
  await ownerActions({ d, T, c, set, accepted, bad, say });

  // the replaced set: paused, and holding nothing (a position opened there before the pause would be left behind
  // once the keeper signs for the new PriceModule)
  const erc = ["function balanceOf(address) view returns (uint256)"];
  for (const [k, a] of Object.entries(d.replaces ?? {})) {
    const o = new ethers.Contract(a, ["function paused() view returns (bool)"], ethers.provider);
    const p = await o.paused().catch(() => null);
    if (p === null) continue; // the old PriceModule has no pause
    eq(p, true, `old ${k} ${a} paused`);
    for (const [sym, t] of Object.entries(T)) eq(await new ethers.Contract(t, erc, ethers.provider).balanceOf(a), 0n, `old ${k} holds no ${sym}`);
  }
  say(bad.length ? `CHECK FAILED: ${bad.join(", ")}` : `CHECK OK${accepted ? " (accepted by the Safe)" : " (before the Safe accepts)"}`);
  if (bad.length && !quiet) process.exitCode = 1;
  return bad;
}

/** What the deploy script does as the owner, per contract, in its order. `*` stands for a value set from a price. */
function expectedActions(accepted) {
  const start = ["OwnershipTransferred(0 -> deployer)"];
  const end = ["OwnershipTransferStarted(deployer -> timelock)", "OwnershipTransferred(deployer -> timelock)"];
  const ACCEPT = "0x79ba5097"; // acceptOwnership()
  return {
    OwnerTimelock: [
      ...start,
      ...["PriceModule", "Credit", "Pool", "OTC"].map((n) => `Instant(${n}, ${ACCEPT})`),
      "OwnershipTransferStarted(deployer -> Safe)",
      ...(accepted ? ["OwnershipTransferred(deployer -> Safe)"] : []),
    ],
    PriceModule: [
      ...start,
      "KeeperSignerSet(keeper)",
      "TokenConfigured(USDC, {enabled: true, keeper: false, decimals: 6, maxDeviationBps: 200, feed: feed USDC, feedMaxAge: 25200})",
      "TokenPegged(USDC, 200)",
      "UsdTokenSet(USDC)",
      "TokenConfigured(WHYPE, {enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: feed WHYPE, feedMaxAge: 22200})",
      "RouteBSet(WHYPE, true)",
      "KeeperAloneSet(WHYPE, true)",
      "KeeperMaxAgeSet(15)",
      ...end,
    ],
    EquatorCredit: [
      ...start,
      "FeeUpdated(0, feeRecipient)",
      "InterestFeeUpdated(1000)",
      "TokenAllowed(USDC, true)",
      "TokenAllowed(WHYPE, true)",
      "TokenAllowed(KNTQ, true)",
      "TokenAllowed(MONTRA, true)",
      "ThresholdTokenSet(WHYPE, 8000)",
      "CapsSet(USDC, 10000000000, 50000000000)",
      "MinPrincipalSet(USDC, 10000000)",
      "MinPrincipalSet(WHYPE, *)",
      "MinPrincipalSet(KNTQ, *)",
      "MinPrincipalSet(MONTRA, 1000000000000000000000)",
      ...end,
    ],
    EquatorPool: [
      ...start,
      "MarketSet(WHYPE, {enabled: true, maxLtvBps: 7500, liqLtvBps: 8000, targetLtvBps: 7000, backstopLtvBps: 8500, bonusBps: 600, decimals: 18, cap: 100000000000, debtScaled: 0, collateral: 0, allocated: 0, borrowIndex: 1000000000000000000000000000, lastAccrual: *})",
      "MinDebtSet(10000000)",
      ...end,
    ],
    EquatorOTC: [
      ...start,
      "TokenAllowed(USDC, true)",
      "TokenAllowed(WHYPE, true)",
      "TokenAllowed(KNTQ, true)",
      "TokenAllowed(MONTRA, true)",
      "FeeUpdated(25, feeRecipient)",
      ...end,
    ],
  };
}

async function ownerActions({ d, T, c, set, accepted, bad, say }) {
  if (d.startBlock === undefined) {
    say("BAD no startBlock in production.json: the owner actions since the deployment were not compared");
    return void bad.push("owner actions");
  }
  // names for the addresses an event can carry
  const names = new Map([
    [ethers.ZeroAddress, "0"],
    ...Object.entries(T).map(([k, a]) => [a, k]),
    ...Object.entries(d.feeds).map(([k, a]) => [ethers.getAddress(a), `feed ${k}`]),
    [ethers.getAddress(d.feeRecipient), "feeRecipient"],
    [ethers.getAddress(d.keeper), "keeper"],
    [ethers.getAddress(d.owner), "Safe"],
    [ethers.getAddress(d.deployer), "deployer"],
    [ethers.getAddress(d.timelock), "timelock"],
    [ethers.getAddress(d.priceModule), "PriceModule"],
    [ethers.getAddress(d.credit), "Credit"],
    [ethers.getAddress(d.pool), "Pool"],
    [ethers.getAddress(d.otc), "OTC"],
  ].map(([a, n]) => [a.toLowerCase(), n]));
  const show = (v) => {
    if (typeof v === "string") return ethers.isAddress(v) ? names.get(v.toLowerCase()) ?? v : v;
    if (v && typeof v === "object" && typeof v.toObject === "function") {
      let o;
      try { o = v.toObject(); } catch { return `[${[...v].map(show).join(", ")}]`; }
      return `{${Object.entries(o).map(([k, x]) => `${k}: ${show(x)}`).join(", ")}}`;
    }
    return String(v);
  };
  const head = await ethers.provider.getBlockNumber();
  const step = Number(process.env.LOG_CHUNK || 200000);
  const logs = [];
  for (let from = d.startBlock; from <= head; from += step) {
    logs.push(...(await ethers.provider.getLogs({ address: set.map(([, a]) => a), fromBlock: from, toBlock: Math.min(head, from + step - 1) })));
  }
  const want = expectedActions(accepted);
  for (const [name, a] of set) {
    const got = [];
    for (const l of logs.filter((x) => x.address.toLowerCase() === a.toLowerCase())) {
      const p = c[name].interface.parseLog(l);
      if (!p) { got.push(`unknown event ${l.topics[0]}`); continue; }
      if (![...OWNER_EVENTS[name], ...OWNERSHIP].includes(p.name)) continue; // a user's event
      got.push(`${p.name}(${OWNERSHIP.includes(p.name) ? `${show(p.args[0])} -> ${show(p.args[1])}` : [...p.args].map(show).join(", ")})`);
    }
    const exp = want[name];
    const same = (g, e) => e.includes("*") ? new RegExp(`^${e.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\d+")}$`).test(g) : g === e;
    const ok = got.length === exp.length && got.every((g, i) => same(g, exp[i]));
    say(`${ok ? "ok " : "BAD"} ${name} owner actions since block ${d.startBlock}: ${got.length}${ok ? "" : ` (want ${exp.length})`}`);
    if (!ok) {
      bad.push(`${name} owner actions`);
      for (let i = 0; i < Math.max(got.length, exp.length); i++) {
        if (got[i] !== undefined && exp[i] !== undefined && same(got[i], exp[i])) continue;
        say(`      ${i + 1}. got  ${got[i] ?? "(nothing)"}\n         want ${exp[i] ?? "(nothing)"}`);
      }
    }
  }
}

module.exports = main;
if (!global.__EQ_NO_AUTORUN) main().catch((e) => { console.error(e); process.exit(1); });
