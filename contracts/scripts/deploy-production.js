// Production deploy of Equator lending on Elysium mainnet (audit 3, fix plan v7): real tokens, RedStone feeds, no pools.
//
//   PRODUCTION=1 OWNER=0x.. KEEPER=0x.. FEE_RECIPIENT=0x.. npx hardhat run scripts/deploy-production.js --network elysium
//
// The deployer configures everything, then hands ownership of all four contracts to a new OwnerTimelock (24 hours on
// listing tokens, feeds and markets; pause, delisting and keeper settings instant), and offers the timelock to OWNER
// (Ownable2Step: OWNER must call acceptOwnership() on it). OWNER is the team's Safe (3 of 4).
// renounceOwnership() always reverts (audit N-04). Nothing is deposited: seeding the vault and the safety fund is done
// by Equator with real USDC after the deploy.
//
// Prices (contracts/README.md, "How a price is decided")
//   K      the keeper's signed Hyperliquid mark: HYPE perp for WHYPE
//   F      the token's RedStone push answer divided by RedStone's USDC answer (USDC is the USD token)
//   USDC   pegged at $1; its RedStone feed is the depeg breaker for opens (USDC_FEED_BPS, default 2%; liquidations
//          always go on at $1) and the divisor of every F
//   WHYPE  route B on, "K alone" on; Pool bonus 6%; Credit level 80%
//   KNTQ and MONTRA  allowed in Credit for fixed-term loans only (no level, no price), and in the OTC; not in
//          PriceModule and not a Pool market (fix review ZC-M-32, ZC-M-33: Equator prices KNTQ nowhere)
//   keeperMaxAge 15 s: a liquidation accepts a keeper price as old as an open does (fix review ZC-M-30)
//
// Each feed is checked before it is used: it must have code, answer, be fresh, and be within a tolerance of
// the expected price (EXPECT_HYPE_USD, else the keeper's /prices at KEEPER_URL, else unchecked).
// FEED_USDC / FEED_HYPE override an address. RedStone's KNTQ feed is read once, here, only to size the smallest KNTQ
// loan (MIN_LOAN_KNTQ, whole tokens, overrides it): no contract is given that feed.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const A = {
  USDC: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
  WHYPE: "0xba876237b0f021a6c6d852d6c26e107997cc5e81",
  KNTQ: "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0",
  MONTRA: "0x063f7cc5339f92a5fd7baf3d22233044fda1f327",
};
// RedStone push feeds on Elysium, from https://app.redstone.finance/push-feeds?networks=elysium
const FEEDS = {
  USDC: "0x2FbeCf9CbaE5eD176751671669d28970E17F884F",
  HYPE: "0xC77ebe5af6Dc3f5183f26779aE25124393963Aa7",
  KNTQ: "0x42b86EB78E7c7cCc78068Ebcc148328b59B71ba2",
};

const num = (k, d) => (process.env[k] !== undefined && process.env[k] !== "" ? Number(process.env[k]) : d);
const usdc = (k, d) => ethers.parseUnits(String(num(k, d)), 6);
const addr = (k) => {
  const v = process.env[k];
  if (!v || !ethers.isAddress(v)) throw new Error(`${k} missing or not an address`);
  return ethers.getAddress(v);
};

async function main() {
  if (process.env.PRODUCTION !== "1") throw new Error("set PRODUCTION=1");
  if (network.config.chainId !== 99901) throw new Error("not Elysium mainnet");
  const [deployer] = await ethers.getSigners();
  const owner = addr("OWNER");
  const keeper = addr("KEEPER");
  const feeTo = addr("FEE_RECIPIENT");
  // A feed's answer may be this old: its 6 h heartbeat plus 10 minutes for the tokens (M-27: a stopped feed ages out
  // sooner), plus an hour for USDC, which moves so little that it is updated on the heartbeat only
  const tokenMaxAge = num("FEED_MAX_AGE_S", 22200);
  const usdcMaxAge = num("USDC_FEED_MAX_AGE_S", 25200);
  const feedAbi = ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"];
  // the expected USD prices: from the env, else from the keeper's signed prices
  let keeperPx = {};
  if (process.env.KEEPER_URL) {
    try {
      const j = await (await fetch(`${process.env.KEEPER_URL.replace(/\/$/, "")}/prices`, { signal: AbortSignal.timeout(5000) })).json();
      keeperPx = Object.fromEntries(Object.entries(j.prices || {}).map(([a, x]) => [a.toLowerCase(), Number(ethers.formatUnits(x.price, 18))]));
    } catch (e) {
      console.log(`keeper prices not read (${e.message})`);
    }
  }
  const expect = (key, token) => num(`EXPECT_${key}_USD`, keeperPx[token.toLowerCase()]);
  /** The feed address for `key`, checked: it has code, answers, is fresh and within `tolPct` of `expectUsd`. */
  const feedFor = async (key, expectUsd, tolPct, maxAge) => {
    const a = ethers.getAddress(process.env[`FEED_${key}`] || FEEDS[key]);
    if ((await ethers.provider.getCode(a)) === "0x") throw new Error(`feed ${key} ${a} has no code`);
    const f = new ethers.Contract(a, feedAbi, ethers.provider);
    const [dec, round, head] = await Promise.all([f.decimals(), f.latestRoundData(), ethers.provider.getBlock("latest")]);
    const usd = Number(ethers.formatUnits(round[1], dec));
    const age = Number(head.timestamp) - Number(round[3]);
    console.log(`feed ${key} ${a}: $${usd}, ${age}s old`);
    if (!(usd > 0) || age < 0 || age > maxAge) throw new Error(`feed ${key} ${a} has no fresh answer`);
    if (expectUsd === undefined) console.log(`  no expected price for ${key}: not compared`);
    else if (Math.abs(usd / expectUsd - 1) * 100 > tolPct) throw new Error(`feed ${key} ${a} says $${usd}, expected about $${expectUsd}`);
    return a;
  };
  console.log("deployer", deployer.address, "owner", owner, "keeper", keeper, "fees", feeTo);

  for (const [k, a] of Object.entries(A)) {
    if ((await ethers.provider.getCode(a)) === "0x") throw new Error(`${k} ${a} has no code`);
  }

  // production-check.js compares each creation transaction with this checkout's build and the expected arguments
  const deployTx = {};
  const dep = async (name, ...a) => {
    const c = await (await ethers.getContractFactory(name)).deploy(...a);
    await c.waitForDeployment();
    deployTx[name] = c.deploymentTransaction().hash;
    return c;
  };
  const send = async (p) => (await p).wait();

  // production-check.js compares every owner action from this block on with what this script does
  const startBlock = await ethers.provider.getBlockNumber();
  const pm = await dep("PriceModule", deployer.address, keeper);
  // USDC at $1, with its feed: the depeg breaker for opens (audit C-15) and the USD token every F is divided by
  const usdcFeed = await feedFor("USDC", 1, 2, usdcMaxAge);
  await send(pm.configurePegged(A.USDC, 6, num("USDC_FEED_BPS", 200), usdcFeed, usdcMaxAge));
  await send(pm.setUsdToken(A.USDC));
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, feedMaxAge: tokenMaxAge, ...o });
  const hypeFeed = await feedFor("HYPE", expect("HYPE", A.WHYPE), 5, tokenMaxAge);
  await send(pm.configureToken(A.WHYPE, cfg({ maxDeviationBps: num("HYPE_DEV_BPS", 150), feed: hypeFeed })));
  // the switches (audit 3 change 2): WHYPE has route B and "K alone"
  await send(pm.setRouteB(A.WHYPE, true));
  await send(pm.setKeeperAlone(A.WHYPE, true));
  // fix review ZC-M-30: a liquidation accepts a keeper price at most 15 s old, like an open. Not a setting of this
  // script: the finding stays closed only at 15, and production-check.js asserts it
  await send(pm.setKeeperMaxAge(15));
  const fHype = await pm.feedPrice(A.WHYPE);
  console.log(`F: WHYPE ${ethers.formatUnits(fHype, 18)} USDC`);
  if (fHype === 0n) throw new Error("no valid F after the listing");

  // P2P: allowlist, 10% of interest to Equator, no origination fee, threshold loans on WHYPE (80%). KNTQ and MONTRA
  // are on the list for fixed-term loans only
  const credit = await dep("EquatorCredit", deployer.address, pm.target);
  await send(credit.setFee(0, feeTo));
  await send(credit.setInterestFee(num("P2P_INTEREST_FEE_BPS", 1000)));
  await send(credit.setAllowedTokens([A.USDC, A.WHYPE, A.KNTQ, A.MONTRA], true));
  await send(credit.setThresholdToken(A.WHYPE, num("P2P_THRESHOLD_HYPE_BPS", 8000)));
  await send(credit.setCaps(A.USDC, usdc("P2P_THRESHOLD_PER_LOAN_USDC", 10000), usdc("P2P_THRESHOLD_TOTAL_USDC", 50000)));
  await send(credit.setMinPrincipal(A.USDC, usdc("MIN_LOAN_USDC", 10)));
  // ZC-M-02: every token that can be lent has a smallest principal worth about MIN_LOAN_USDC. WHYPE at F now. KNTQ
  // and MONTRA have no price on chain: KNTQ at RedStone's answer as read here, once (or MIN_LOAN_KNTQ, whole
  // tokens), MONTRA at MIN_LOAN_MONTRA (whole tokens, default 1,000). The owner can change each.
  const minUsd = ethers.parseUnits(String(num("MIN_LOAN_USDC", 10)), 18);
  const minHype = (minUsd * 10n ** 18n) / fHype; // 18 decimals
  console.log(`smallest WHYPE loan: ${ethers.formatUnits(minHype, 18)}`);
  await send(credit.setMinPrincipal(A.WHYPE, minHype));
  let minKntq;
  if (num("MIN_LOAN_KNTQ") !== undefined) minKntq = ethers.parseUnits(String(num("MIN_LOAN_KNTQ")), 18);
  else {
    const kf = new ethers.Contract(await feedFor("KNTQ", expect("KNTQ", A.KNTQ), 8, tokenMaxAge), feedAbi, ethers.provider);
    const [kd, kr] = await Promise.all([kf.decimals(), kf.latestRoundData()]);
    minKntq = (minUsd * 10n ** kd) / kr[1]; // USD answer with kd decimals; KNTQ has 18
  }
  console.log(`smallest KNTQ loan: ${ethers.formatUnits(minKntq, 18)}`);
  await send(credit.setMinPrincipal(A.KNTQ, minKntq));
  await send(credit.setMinPrincipal(A.MONTRA, ethers.parseUnits(String(num("MIN_LOAN_MONTRA", 1000)), 18)));

  // Pooled market: USDC vault, WHYPE 75/80/70/85, a fixed bonus per market (audit 3 change 8). No KNTQ market
  const pool = await dep("EquatorPool", A.USDC, pm.target, deployer.address, feeTo, keeper);
  await send(pool.setMarket(A.WHYPE, 7500, 8000, 7000, 8500, num("POOL_BONUS_HYPE_BPS", 600), usdc("POOL_CAP_HYPE_USDC", 100000)));
  await send(pool.setMinDebt(usdc("MIN_LOAN_USDC", 10)));

  // OTC (audit 3 change 11): the 13 December fixes, the token allowlist, M-18 and M-20. OTC_TOKENS overrides the list.
  const otc = await dep("EquatorOTC", deployer.address);
  const otcTokens = process.env.OTC_TOKENS ? process.env.OTC_TOKENS.split(",").map((x) => ethers.getAddress(x.trim())) : [A.USDC, A.WHYPE, A.KNTQ, A.MONTRA];
  await send(otc.setAllowedTokens(otcTokens, true));
  await send(otc.setFee(num("OTC_FEE_BPS", 25), feeTo));

  // The owner of the four is the timelock (plan version 4): it takes each of them over here, in two steps, and is
  // then offered to OWNER. Until OWNER accepts it, the deployer can only use the timelock's instant list (pause,
  // delist, keeper settings); listing a token, a feed or a market already waits 24 hours for the deployer too.
  const tl = await dep("OwnerTimelock", deployer.address, pm.target, pool.target, credit.target, otc.target);
  const acceptData = pm.interface.encodeFunctionData("acceptOwnership");
  for (const c of [pm, credit, pool, otc]) {
    await send(c.transferOwnership(tl.target));
    await send(tl.instant(c.target, acceptData));
  }
  if (owner !== deployer.address) await send(tl.transferOwnership(owner));

  const block = await ethers.provider.getBlockNumber();
  const file = path.join(__dirname, "..", "deployments", "production.json");
  // the set this one replaces stays on record: its loans run off on the old addresses
  let prev;
  try {
    prev = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  // A dry run (on a fork, or on a local chain) writes this file too. prod-dryrun.js and prod-local.js put the real
  // one back, unless they were cut short. A dry run's contracts are not on Elysium: the set it replaced is the real
  // one, and what it lists as earlier is what this deploy must list.
  const list = (v) => (Array.isArray(v) ? v : []);
  const replaced = prev?.dryRun ? prev.replaces : prev;
  // Everything older than the replaced set stays on record too, so the owner's page can still list it: a contract
  // that is left behind is still on the chain, and still somebody's to pause.
  const earlier = prev?.dryRun
    ? list(prev.earlier)
    : [
        ...list(prev?.earlier),
        ...[["Credit", prev?.replaces?.credit], ["Pool", prev?.replaces?.pool], ["PriceModule", prev?.replaces?.priceModule]].filter(([, a]) => a).map(([kind, address]) => ({ kind, address })),
        ...list(prev?.replacedPools).map((address) => ({ kind: "Pool", address })),
        ...(prev?.replaces?.otc ? [{ kind: "OTC", address: prev.replaces.otc }] : []),
      ];
  // the live OTC was deployed apart from this script: PREV_OTC puts it on record as the one this set replaces
  if (replaced && !replaced.otc && process.env.PREV_OTC) replaced.otc = ethers.getAddress(process.env.PREV_OTC);
  const out = {
    chainId: 99901,
    production: true,
    ...(network.name === "hardhat" ? { dryRun: true } : {}),
    credit: credit.target,
    pool: pool.target,
    priceModule: pm.target,
    otc: otc.target,
    timelock: tl.target,
    tokens: A,
    feeds: { USDC: usdcFeed, WHYPE: hypeFeed },
    keeper,
    feeRecipient: feeTo,
    pendingOwner: owner,
    // the owner page reads these: the timelock owns the four; the Safe (OWNER) owns the timelock once it has
    // called acceptOwnership() on it
    owner,
    ...(prev?.ownerNote ? { ownerNote: prev.ownerNote } : {}),
    deployer: deployer.address,
    startBlock,
    deployTx,
    fromBlock: block,
    poolFromBlock: block,
    keeperTokens: [
      { address: A.WHYPE, hl: "HYPE", market: "perp" },
      { address: A.USDC, hl: "USDC", market: "usd" },
    ],
    ...(replaced?.credit ? { replaces: { credit: replaced.credit, pool: replaced.pool, priceModule: replaced.priceModule, ...(replaced.otc ? { otc: replaced.otc } : {}) } } : {}),
    ...(earlier.length ? { earlier } : {}),
  };
  console.log("DEPLOYED", JSON.stringify(out));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  if (owner !== deployer.address) console.log(`NEXT: ${owner} calls acceptOwnership() on the timelock ${tl.target}`);
}
module.exports = main;
if (!global.__EQ_NO_AUTORUN) main().catch((e) => { console.error(e); process.exit(1); });
