// Render entry point for the keeper service: the production keeper on Elysium mainnet (SUITE=production), and the
// testnet rehearsals. On mainnet it runs nothing else (see the mainnet guard below).
// First boot (no CREDIT_ADDRESS): waits for the deployer to be funded, funds the borrower and keeper
// wallets, deploys the contracts, starts the keeper, runs the scenario loans, then keeps the keeper up.
// Later boots (CREDIT_ADDRESS set): starts the keeper only.
// GET /status shows progress; /health and /prices proxy to the keeper once it runs. /own.json is a read-only list of
// what the owner may still have to accept or pause. The owner's signing page is not served here (audit L-06): it is
// the static owner/equator-owner.html, opened from the owner's own disk.
//
// Env: DEPLOYER_PK, BORROWER_PK, KEEPER_PK, optional CREDIT_ADDRESS, TOKENS, ELYSIUM_TESTNET_RPC_URL, PORT

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { runningSet, oldContracts, expectedOwner } from "./own.mjs";
import { isWorking, isWorkingOnMainnet } from "./stages.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.join(here, "..", "contracts");
// NETWORK=elysium runs the mainnet rehearsal (test tokens only); default is testnet.
const NETWORK = process.env.NETWORK === "elysium" ? "elysium" : "elysiumTestnet";
const MAINNET = NETWORK === "elysium";
const RPC = MAINNET
  ? process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz"
  : process.env.ELYSIUM_TESTNET_RPC_URL || "https://testnet-rpc.elysium.kinetiq.xyz";
const DEPLOYMENT_FILE = MAINNET ? "mainnet-rehearsal.json" : "testnet.json";
const NEED = ethers.parseEther(MAINNET ? "0.05" : "0.3");
const GIVE = ethers.parseEther(MAINNET ? "0.01" : "0.1");
const KEEPER_PORT = 8081;
const status = { network: NETWORK, stage: "starting", deployer: null, deployment: null, scenario: [], errors: [] };
const log = (s) => {
  console.log(`[testnet] ${s}`);
};

// ---------------------------------------------------------------- mainnet guard (audit N-02)
// Elysium mainnet. On it the wrapper runs nothing but SUITE=production on the set production.json records, and a
// setting that would leave the live contracts without a keeper stops the service (exit 1) instead of idling: a deploy
// then fails visibly and the instance before it keeps running.
const MAINNET_CHAIN = 99901;
let chainId = null; // the RPC's own answer, asked at start: NETWORK alone does not say which chain the RPC is
const onMainnet = () => MAINNET || chainId === MAINNET_CHAIN;
/** Posts to ALERT_WEBHOOK (Slack/Discord-compatible) without waiting on it. */
const alertHook = (text) => {
  log(text);
  if (!process.env.ALERT_WEBHOOK) return;
  fetch(process.env.ALERT_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(5000) }).catch((e) => log(`alert failed: ${e.message}`));
};
/** status.stage needs a person. On mainnet: say so and stop, so the host shows a failed service. */
const refuse = () => {
  log(status.stage);
  if (!onMainnet()) return;
  alertHook(`Equator keeper service on Elysium mainnet stopped: ${status.stage}`);
  setTimeout(() => process.exit(1), 3000);
};
async function rpcChainId() {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }), signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      if (j.error || typeof j.result !== "string") throw new Error(j.error?.message || "no chain id in the answer");
      return Number(BigInt(j.result));
    } catch (e) {
      // a fixed message: the RPC's own answer (which can echo a keyed URL) is not published in /status (S-30)
      if (i >= 4) throw new Error(`could not ask the RPC for its chain id (${e.name === "TimeoutError" ? "timeout" : e instanceof SyntaxError ? "not a JSON answer" : "error"})`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
const sameAddr = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const productionFile = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(contracts, "deployments", "production.json"), "utf8"));
  } catch {
    return null;
  }
};
/** Why PROD_CREDIT / PROD_POOL are not the live set recorded in production.json, or null when they are. */
function notTheLiveSet(credit, pool) {
  const f = productionFile();
  if (!f || f.chainId !== MAINNET_CHAIN || !ethers.isAddress(f.credit || "")) return "contracts/deployments/production.json does not record a mainnet deployment";
  if (!sameAddr(credit, f.credit)) return `PROD_CREDIT is ${credit || "not set"}, but the live Credit in production.json is ${f.credit}`;
  if (f.pool && !sameAddr(pool, f.pool)) return `PROD_POOL is ${pool || "not set"}, but the live Pool in production.json is ${f.pool}`;
  if (!f.pool && pool) return `PROD_POOL is ${pool}, but production.json records no Pool`;
  return null;
}
const warnings = () => [
  ...(onMainnet() && !process.env.ALERT_WEBHOOK ? ["ALERT_WEBHOOK is not set: nobody is told when the keeper stops or turns unhealthy"] : []),
  ...["DEPLOYER_PK", "BORROWER_PK"].filter((k) => process.env.SUITE === "production" && status.stage === "keeper" && process.env[k]).map((k) => `${k} is set on a production service that only runs the keeper: remove it`),
];

// Keeper restarts in the last minute: a crash loop is reported unhealthy, not "ok".
const restarts = [];
const crashLooping = () => restarts.filter((t) => Date.now() - t < 60_000).length >= 3;

// ---------------------------------------------------------------- the owner's page
/** A contract's PriceModule never changes (it is immutable in Credit and in Pool), so it is asked of the chain once. */
const priceModuleOf = new Map();
/** prices() of a Credit or Pool, straight from the RPC with a hard timeout: the page must answer when the chain does not. */
async function pricesOf(a) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: a, data: "0xd3419bf3" }, "latest"] }),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || "the call failed");
  // an address with no contract answers "0x": a mistyped PROD_CREDIT must not pass for a deployment
  if (typeof j.result !== "string" || j.result.length !== 66 || /^0x0+$/.test(j.result)) throw new Error("it names no price contract, so it is not a Credit or Pool on this chain");
  return ethers.getAddress("0x" + j.result.slice(26));
}
/** What /own lists: the contracts this service runs on, the ones a redeploy left behind, and the owner's wallet. */
async function ownPage() {
  let file = null;
  try {
    file = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", "production.json"), "utf8"));
  } catch {}
  const page = { stage: status.stage, owner: expectedOwner({ env: process.env, file }), contracts: null, old: [], problems: [] };
  const live = runningSet({ env: process.env, deployment: status.deployment, file });
  if (live.why) {
    page.problems.push(live.why);
    return page;
  }
  // The PriceModule is the one these contracts read their prices from, asked of the chain. The file may name the
  // PriceModule of the set before this one (see own.mjs).
  const key = `${live.credit}|${live.pool}`.toLowerCase();
  if (!priceModuleOf.has(key)) {
    let ofCredit, ofPool;
    try {
      ofCredit = await pricesOf(live.credit);
    } catch (e) {
      page.problems.push(`Could not read the price contract of Credit ${live.credit} from the chain: ${e.message}. Reload in a moment, or check PROD_CREDIT.`);
      return page;
    }
    try {
      ofPool = live.pool ? await pricesOf(live.pool) : null;
    } catch (e) {
      page.problems.push(`Could not read the price contract of Pool ${live.pool} from the chain: ${e.message}. Reload in a moment, or check PROD_POOL.`);
      return page;
    }
    if (ofPool && ofPool !== ofCredit) {
      page.problems.push(`Credit ${live.credit} and Pool ${live.pool} read their prices from different contracts (${ofCredit} and ${ofPool}), so they are not one deployment. Check PROD_CREDIT and PROD_POOL.`);
      return page;
    }
    priceModuleOf.set(key, ofCredit);
  }
  const priceModule = priceModuleOf.get(key);
  page.contracts = { PriceModule: priceModule, Credit: live.credit, ...(live.pool ? { Pool: live.pool } : {}) };
  const { old, problems } = oldContracts({ env: process.env, file, running: { ...live, priceModule } });
  page.old = old;
  page.problems.push(...problems);
  return page;
}

/** The keeper's /health, checked against what this service should run. { ok, alive, body } */
async function healthNow() {
  const base = { stage: status.stage, warnings: warnings() };
  if (crashLooping()) {
    const n = restarts.filter((t) => Date.now() - t < 60_000).length;
    return { ok: false, alive: false, body: { ...base, problems: [`keeper restarted ${n} times in the last minute`] } };
  }
  let j;
  try {
    const r = await fetch(`http://127.0.0.1:${KEEPER_PORT}/health`, { signal: AbortSignal.timeout(5000) });
    j = await r.json();
  } catch {
    // keeper not answering. Only while the wrapper is still getting there by itself is that expected. On mainnet only
    // the production deploy stages count: a rehearsal's stages there mean the live contracts have no keeper.
    const rehearsal = process.env.MAINNET_REHEARSAL === "1" && process.env.SUITE !== "production";
    const ok = onMainnet() && !rehearsal ? isWorkingOnMainnet(status.stage) : isWorking(status.stage);
    return { ok, alive: ok, body: { ...base, problems: ok ? [] : ["keeper not answering"] } };
  }
  const problems = [...(Array.isArray(j.problems) ? j.problems : [])];
  let wrongSet = false;
  if (onMainnet()) {
    // the keeper must answer for the contracts this service was set to run, on mainnet, with the live PriceModule
    const d = status.deployment || {};
    const f = productionFile();
    const why = [
      ...(j.chainId !== MAINNET_CHAIN ? [`the keeper runs on chain ${j.chainId}, not ${MAINNET_CHAIN}`] : []),
      ...(!sameAddr(j.credit, d.credit) ? [`the keeper runs on Credit ${j.credit}, not ${d.credit}`] : []),
      ...(d.pool && !sameAddr(j.pool, d.pool) ? [`the keeper runs on Pool ${j.pool}, not ${d.pool}`] : []),
      ...(f && sameAddr(f.credit, d.credit) && f.priceModule && !sameAddr(j.priceModule, f.priceModule) ? [`the keeper signs for PriceModule ${j.priceModule}, not ${f.priceModule}`] : []),
    ];
    wrongSet = why.length > 0;
    problems.push(...why);
  }
  const wedged = typeof j.lastCheckMsAgo !== "number" ? !j.catchingUp : j.lastCheckMsAgo > 300_000;
  return { ok: !problems.length, alive: !wrongSet && !wedged, body: { ...j, ...base, problems } };
}

// Audit N-02: say it when /health has not been ok for HEALTH_ALERT_MS (default 3 minutes), every 30 minutes while it
// lasts, and once when it is ok again. Needs ALERT_WEBHOOK.
const healthAlertMs = Number(process.env.HEALTH_ALERT_MS || 180_000);
let notOkSince = 0, lastHealthAlert = 0;
setInterval(async () => {
  try {
    const h = await healthNow();
    if (h.ok) {
      if (lastHealthAlert) alertHook(`Equator keeper is healthy again (${status.network}).`);
      notOkSince = 0;
      lastHealthAlert = 0;
      return;
    }
    notOkSince ||= Date.now();
    if (Date.now() - notOkSince >= healthAlertMs && Date.now() - lastHealthAlert >= 1_800_000) {
      lastHealthAlert = Date.now();
      alertHook(`Equator keeper unhealthy for ${Math.round((Date.now() - notOkSince) / 60000)} min (${status.network}): ${h.body.problems.join("; ") || status.stage}`);
    }
  } catch (e) {
    log(`health watchdog: ${e.message}`);
  }
}, 30_000).unref();

http
  .createServer(async (req, res) => {
    // an exception in here must never take the wrapper (and the keeper's supervisor) down
    try {
    // the path decides, never the query string: a reader behind a cache can add one to ask again
    const route = (req.url || "/").split("?")[0];
    if (route === "/status") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify(status, null, 2));
    }
    if (route === "/own") {
      // Audit L-06: the process that holds the keeper key never serves a page the owner signs from
      res.writeHead(410, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" });
      return res.end("The owner's page is no longer served by the keeper service. Open owner/equator-owner.html from the repository on your own computer, after checking its SHA-256 against owner/README.md.\n");
    }
    if (route === "/own.json") {
      // read only: what the owner may still have to accept or pause. Nothing here builds a transaction.
      const page = await ownPage();
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify(page, null, 2));
    }
    if (route === "/health" || route === "/alive") {
      const h = await healthNow();
      // /alive is the host's health check: it fails only where a restart or a failed deploy is the right answer (no
      // keeper, the wrong contracts, a crash loop, a wedged work loop). /health fails on every problem, for alerts.
      const ok = route === "/alive" ? h.alive : h.ok;
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
      return res.end(JSON.stringify({ ...h.body, ok }));
    }
    if (route === "/prices" || route === "/loans") {
      try {
        const r = await fetch(`http://127.0.0.1:${KEEPER_PORT}${route}`, { signal: AbortSignal.timeout(5000) });
        res.writeHead(r.status, { "content-type": "application/json", "access-control-allow-origin": "*" });
        return res.end(await r.text());
      } catch {
        res.writeHead(503, { "content-type": "application/json" });
        return res.end(JSON.stringify({ ok: false, problems: ["keeper not answering"], stage: status.stage }));
      }
    }
    res.writeHead(404).end();
    } catch (e) {
      log(`request ${req.url} failed: ${e.message}`);
      try {
        res.writeHead(500).end();
      } catch {}
    }
  })
  .listen(Number(process.env.PORT || 10000));

const run = (cmd, args, cwd, env = {}) =>
  new Promise((resolve, reject) => {
    let out = "";
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env } });
    p.stdout.on("data", (d) => ((out += d), process.stdout.write(d)));
    p.stderr.on("data", (d) => ((out += d), process.stderr.write(d)));
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`))));
  });

const startKeeper = (credit, tokens, extra = {}) => {
  // the keeper needs only its own key: the deploy and borrower keys never reach it
  const { DEPLOYER_PK, BORROWER_PK, ...rest } = process.env;
  const p = spawn("node", [path.join(here, "keeper.mjs")], {
    cwd: here,
    env: { ...rest, RPC_URL: RPC, CREDIT_ADDRESS: credit, TOKENS: tokens, PORT: String(KEEPER_PORT), ...extra },
    stdio: "inherit",
  });
  p.on("close", (code) => {
    restarts.push(Date.now());
    while (restarts.length > 20) restarts.shift();
    log(`keeper exited ${code}, restarting in 5s${crashLooping() ? " (crash loop: /health reports 503)" : ""}`);
    setTimeout(() => startKeeper(credit, tokens, extra), 5000);
  });
};

const hypeMark = async () => {
  const r = await fetch(process.env.HL_URL || "https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
  const [meta, ctxs] = await r.json();
  return Number(ctxs[meta.universe.findIndex((a) => a.name === "HYPE")].markPx);
};
const tickFor = (usd) => Math.floor(Math.log((usd * 1e6) / 1e18) / Math.log(1.0001));

// Rehearsal only: keeps the stand-in TWAP pool for tHYPE at the Hyperliquid mark (a 4th wallet, derived from the
// deployer key, so its nonces never clash with the scenario's).
const twapUpdater = (provider) =>
  new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(`${process.env.DEPLOYER_PK}:twap-updater`)), provider);
const startTwapUpdater = (provider, hypeTwap) => {
  const w = twapUpdater(provider);
  const c = new ethers.Contract(hypeTwap, ["function setTick(int24)", "function avgTick() view returns (int24)"], w);
  const tickOnce = async () => {
    try {
      const want = tickFor(await hypeMark());
      if (Math.abs(Number(await c.avgTick()) - want) >= 10) await (await c.setTick(want)).wait(); // ~0.1%
    } catch (e) {
      log(`twap update failed: ${e.shortMessage ?? e.message}`);
    }
  };
  tickOnce();
  setInterval(tickOnce, 20000);
};

const tokensFor = (d) =>
  JSON.stringify([
    { address: d.tHYPE, hl: "HYPE", market: "perp" },
    { address: d.tUSDC, hl: "USDC", market: "usd" },
  ]);

async function main() {
  // accept keys pasted with or without the 0x prefix
  for (const k of ["DEPLOYER_PK", "BORROWER_PK", "KEEPER_PK"]) {
    const v = (process.env[k] || "").trim();
    if (/^[0-9a-fA-F]{64}$/.test(v)) process.env[k] = "0x" + v;
    else process.env[k] = v;
  }
  if (process.env.SUITE === "production") return productionSuite();
  chainId = await rpcChainId();
  status.chainId = chainId;
  if (chainId === MAINNET_CHAIN && process.env.MAINNET_REHEARSAL !== "1") {
    status.stage = "refusing: the RPC is Elysium mainnet (chain 99901) and SUITE is not production. Set SUITE=production (with PROD_CREDIT and PROD_POOL), or MAINNET_REHEARSAL=1 for a deliberate rehearsal on mainnet.";
    return refuse();
  }
  const missing = ["DEPLOYER_PK", "BORROWER_PK", "KEEPER_PK"].filter((k) => !/^0x[0-9a-fA-F]{64}$/.test(process.env[k] || ""));
  if (missing.length) {
    status.stage = `waiting for env vars: ${missing.join(", ")}`;
    log(status.stage);
    return; // the web server stays up; add the keys in Render and it redeploys
  }
  if (process.env.PROD_DRYRUN === "1") await prodDryrun();
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PK, provider);
  const borrower = new ethers.Wallet(process.env.BORROWER_PK).address;
  const keeper = new ethers.Wallet(process.env.KEEPER_PK).address;
  status.deployer = deployer.address;

  const lending = process.env.SUITE === "lending";
  // Lending suite reads LENDING_* so the old P2P-only CREDIT_ADDRESS/TOKENS can't make it skip its deploy.
  const E = lending
    ? { credit: process.env.LENDING_CREDIT, pool: process.env.LENDING_POOL, tokens: process.env.LENDING_TOKENS, from: process.env.LENDING_FROM_BLOCK, twap: process.env.LENDING_HYPE_TWAP }
    : { credit: process.env.CREDIT_ADDRESS, tokens: process.env.TOKENS };
  if (E.credit) {
    status.stage = "keeper";
    status.deployment = { credit: E.credit, pool: E.pool };
    const extra = E.pool ? { POOL_ADDRESS: E.pool, POOL_FROM_BLOCK: E.from || "0" } : {};
    startKeeper(E.credit, E.tokens, extra);
    if (E.twap) startTwapUpdater(provider, E.twap);
    return;
  }

  status.stage = "waiting for testnet HYPE";
  for (let i = 0; ; i++) {
    const bal = await provider.getBalance(deployer.address);
    if (bal >= NEED) break;
    if (i % 6 === 0) log(`fund the deployer with ${ethers.formatEther(NEED)}+ HYPE on ${NETWORK}: ${deployer.address} (balance ${ethers.formatEther(bal)})`);
    await new Promise((r) => setTimeout(r, 10000));
  }

  status.stage = "funding borrower and keeper";
  const updater = twapUpdater(provider).address;
  for (const to of [borrower, keeper, updater]) {
    if ((await provider.getBalance(to)) < GIVE / 2n) {
      await (await deployer.sendTransaction({ to, value: GIVE })).wait();
    }
  }

  if (lending) return lendingSuite(provider, updater);

  status.stage = "deploying";
  // every token that is not pegged is priced from a keeper price and a pool: tHYPE gets a stand-in pool, kept at the mark
  await run("npx", ["hardhat", "run", "scripts/deploy-testnet.js", "--network", NETWORK], contracts, { REHEARSAL: "1", DEPLOYMENT_FILE, HYPE_USD: String(await hypeMark()), TWAP_UPDATER: updater });
  const d = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", DEPLOYMENT_FILE), "utf8"));
  status.deployment = d;
  log(`DEPLOYMENT ${JSON.stringify(d)}`);
  startTwapUpdater(provider, d.hypeTwap);

  status.stage = "keeper + scenario";
  startKeeper(d.credit, tokensFor(d));
  await new Promise((r) => setTimeout(r, 8000));
  const out = await run("npx", ["hardhat", "run", "scripts/testnet-scenario.js", "--network", NETWORK], contracts, { DEPLOYMENT_FILE });
  status.scenario = out.split("\n").filter((l) => /^\s*\d\.|loan \d+:|HYPE mark/.test(l));
  status.stage = "keeper";
  log("SCENARIO DONE");
}

// SUITE=production: the real launch on Elysium mainnet.
// First boot: deploys with DEPLOYER_PK (only at nonce PROD_DEPLOY_NONCE, so a restart can never deploy twice), then runs the keeper. Once PROD_CREDIT / PROD_POOL / PROD_FROM_BLOCK are set, boots run the
// keeper only. Env: DEPLOYER_PK, KEEPER_PK, OWNER, FEE_RECIPIENT, ELYSIUM_RPC_URL, optional FEEDS=0 (deploy without the RedStone push feeds).
async function productionSuite() {
  status.network = "elysium (production)";
  if (process.env.NETWORK !== "elysium") {
    status.stage = "set NETWORK=elysium for the production suite";
    return refuse();
  }

  // keeper only (PROD_CREDIT is an address, no pool redeploy): only the keeper's key is needed, so the deploy key
  // does not have to stay in the hosted environment
  const keeperOnly = !!process.env.PROD_CREDIT && process.env.PROD_CREDIT !== "new" && process.env.PROD_POOL !== "new";
  // each setting is named once: by itself when it is missing, with what it must look like when it is set wrong
  const need = [];
  for (const k of keeperOnly ? ["KEEPER_PK"] : ["DEPLOYER_PK", "KEEPER_PK"])
    if (!/^0x[0-9a-fA-F]{64}$/.test(process.env[k] || "")) need.push(process.env[k] ? `${k} (0x and 64 hex characters)` : k);
  if (!keeperOnly) for (const k of ["OWNER", "FEE_RECIPIENT"]) if (!ethers.isAddress(process.env[k] || "")) need.push(process.env[k] ? `${k} (an address)` : k);
  if (need.length) {
    status.stage = `waiting for env vars: ${need.join(", ")}`;
    return refuse();
  }
  // settings first (they need no chain), then the chain: the production suite runs only on Elysium mainnet
  chainId = await rpcChainId();
  status.chainId = chainId;
  if (chainId !== MAINNET_CHAIN) {
    status.stage = `refusing: the production suite runs on Elysium mainnet (chain ${MAINNET_CHAIN}), and the RPC is chain ${chainId}`;
    return refuse();
  }
  // PROD_DRYRUN=1: rehearse the deploy + smoke on a local fork first (touches nothing on chain)
  if (process.env.PROD_DRYRUN === "1" && !keeperOnly) {
    await prodDryrun();
    // a rehearsal that fails stops the real deploy: it used to be logged and the deploy went ahead
    if (status.prodDryrun?.error) {
      status.stage = "production dry run failed: nothing was deployed. See the log, fix it and restart; or set PROD_CREDIT and PROD_POOL to addresses to run the keeper only.";
      return refuse();
    }
  }
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
  const keeper = new ethers.Wallet(process.env.KEEPER_PK).address;
  status.keeper = keeper;
  const usdc = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
  const tokensJson = () => {
    // A set deployed with the owner timelock names the tokens its keeper signs in production.json (keeperTokens):
    // KNTQ and MONTRA are not priced by that set, so the keeper must not sign them or alert on their missing F.
    try {
      const f = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", "production.json"), "utf8"));
      if (f.timelock && Array.isArray(f.keeperTokens) && f.keeperTokens.length) return JSON.stringify(f.keeperTokens);
    } catch {}
    // the set before the timelock: KNTQ is priced there
    return JSON.stringify([
      { address: "0xba876237b0f021a6c6d852d6c26e107997cc5e81", hl: "HYPE", market: "perp" },
      { address: "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0", hl: "KNTQ", market: "spot" },
      // MONTRA is not priced since the v7 contracts (no pools): fixed-term Credit loans and the OTC only
      { address: usdc, hl: "USDC", market: "usd" }, // pegged on-chain: the contract ignores this price, the keeper uses it for LTV
    ]);
  };

  if (keeperOnly) {
    const why = notTheLiveSet(process.env.PROD_CREDIT, process.env.PROD_POOL);
    if (why) {
      status.stage = `refusing: ${why}. Fix the setting, or commit production.json with the new set first.`;
      return refuse();
    }
    status.stage = "keeper";
    status.deployment = { credit: process.env.PROD_CREDIT, pool: process.env.PROD_POOL };
    startKeeper(process.env.PROD_CREDIT, tokensJson(), {
      POOL_ADDRESS: process.env.PROD_POOL || "",
      POOL_FROM_BLOCK: process.env.PROD_FROM_BLOCK || "0",
    });
    return;
  }
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PK, provider);
  status.deployer = deployer.address;

  // PROD_POOL=new (with PROD_CREDIT set): redeploy only the pool, guarded by PROD_DEPLOY_NONCE like a full deploy
  if (process.env.PROD_POOL === "new" && process.env.PROD_CREDIT && process.env.PROD_CREDIT !== "new") {
    const n = await provider.getTransactionCount(deployer.address);
    if (n !== Number(process.env.PROD_DEPLOY_NONCE || 0)) {
      status.stage = `deployer nonce is ${n}, not PROD_DEPLOY_NONCE=${process.env.PROD_DEPLOY_NONCE || 0}: not redeploying the pool. Set PROD_POOL to the pool address.`;
      return refuse();
    }
    status.stage = "redeploying the pool";
    log(status.stage);
    await run("npx", ["hardhat", "run", "scripts/deploy-pool-only.js", "--network", "elysium"], contracts, { PRODUCTION: "1", KEEPER: keeper, BORROWER_PK: "" });
    const d = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", "production.json"), "utf8"));
    status.deployment = d;
    log(`POOL REDEPLOYED ${d.pool} fromBlock ${d.poolFromBlock}; owner calls acceptOwnership() on it`);
    status.stage = "keeper";
    startKeeper(process.env.PROD_CREDIT, tokensJson(), { POOL_ADDRESS: d.pool, POOL_FROM_BLOCK: String(d.poolFromBlock) });
    return;
  }

  // PROD_CREDIT=new forces a fresh deploy (still guarded by PROD_DEPLOY_NONCE); an address runs the keeper only
  if (process.env.PROD_CREDIT && process.env.PROD_CREDIT !== "new") {
    const why = notTheLiveSet(process.env.PROD_CREDIT, process.env.PROD_POOL);
    if (why) {
      status.stage = `refusing: ${why}. Fix the setting, or commit production.json with the new set first.`;
      return refuse();
    }
    status.stage = "keeper";
    status.deployment = { credit: process.env.PROD_CREDIT, pool: process.env.PROD_POOL };
    startKeeper(process.env.PROD_CREDIT, tokensJson(), {
      POOL_ADDRESS: process.env.PROD_POOL || "",
      POOL_FROM_BLOCK: process.env.PROD_FROM_BLOCK || "0",
    });
    return;
  }

  // Deploy only while the deployer's nonce is the one recorded before launch (PROD_DEPLOY_NONCE, default 0):
  // the deploy itself moves the nonce, so a restart can never deploy a second set of contracts.
  const nonce = await provider.getTransactionCount(deployer.address);
  if (nonce !== Number(process.env.PROD_DEPLOY_NONCE || 0)) {
    status.stage = `deployer nonce is ${nonce}, not PROD_DEPLOY_NONCE=${process.env.PROD_DEPLOY_NONCE || 0}: not deploying. Set PROD_CREDIT, PROD_POOL and PROD_FROM_BLOCK to run the keeper.`;
    return refuse();
  }
  status.stage = "waiting for deployer gas";
  for (let i = 0; ; i++) {
    const bal = await provider.getBalance(deployer.address);
    if (bal >= ethers.parseEther("0.05")) break;
    if (i % 6 === 0) log(`send ~0.2 HYPE on Elysium to the deployer ${deployer.address} (balance ${ethers.formatEther(bal)})`);
    await new Promise((r) => setTimeout(r, 10000));
  }
  if ((await provider.getBalance(keeper)) === 0n) log(`warning: keeper ${keeper} has no HYPE; it can't send liquidations until funded`);

  status.stage = "deploying to mainnet";
  log(status.stage);
  await run("npx", ["hardhat", "run", "scripts/deploy-production.js", "--network", "elysium"], contracts, {
    PRODUCTION: "1",
    KEEPER: keeper,
    BORROWER_PK: "",
  });
  const d = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", "production.json"), "utf8"));
  status.deployment = d;
  log(`PRODUCTION DEPLOYED ${JSON.stringify(d)}`);
  log(
    `NEXT: set PROD_CREDIT=${d.credit} PROD_POOL=${d.pool} PROD_FROM_BLOCK=${d.fromBlock}; owner ${d.pendingOwner} calls acceptOwnership() on ` +
      (d.timelock ? `the timelock ${d.timelock} (it already owns the four contracts)` : `${d.priceModule}, ${d.credit}, ${d.pool}`),
  );
  status.stage = "keeper";
  startKeeper(d.credit, tokensJson(), { POOL_ADDRESS: d.pool, POOL_FROM_BLOCK: String(d.fromBlock) });
}

// Production deploy + smoke test on a local fork of Elysium mainnet (no transactions reach the chain).
async function prodDryrun() {
  status.stage = "production dry run on a mainnet fork";
  const env = {
    FORK_URL: RPC,
    PRODUCTION: "1",
    OWNER: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", // hardhat accounts #2, #1, #3
    KEEPER: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    FEE_RECIPIENT: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  };
  try {
    // one hardhat process so the deploy and the smoke share the same fork
    const out = await run("npx", ["hardhat", "run", "scripts/prod-dryrun.js", "--network", "hardhat"], contracts, env);
    status.prodDryrun = out.split("\n").filter((l) => /TWAP|getPrices|borrow|repaid|allowlist|owner|SMOKE|NEXT|DEPLOYED/.test(l));
    log("PROD DRYRUN OK");
  } catch (e) {
    status.prodDryrun = { error: e.message };
    log(`PROD DRYRUN FAILED ${e.message}`);
  }
}

// Credit (P2P) + Pool rehearsal: deploy, keeper with pool support, stand-in TWAP updater, scenario.
async function lendingSuite(provider, updater) {
  const file = "lending-rehearsal.json";
  status.stage = "deploying lending suite";
  const fromBlock = await provider.getBlockNumber();
  const hype = await hypeMark();
  await run("npx", ["hardhat", "run", "scripts/deploy-rehearsal.js", "--network", NETWORK], contracts, {
    REHEARSAL: "1",
    DEPLOYMENT_FILE: file,
    HYPE_USD: String(hype),
    TWAP_UPDATER: updater,
  });
  const d = JSON.parse(fs.readFileSync(path.join(contracts, "deployments", file), "utf8"));
  status.deployment = { ...d, fromBlock };
  log(`DEPLOYMENT ${JSON.stringify(status.deployment)}`);
  const tokens = JSON.stringify([
    { address: d.tHYPE, hl: "HYPE", market: "perp" },
    { address: d.tUSDC, hl: "USDC", market: "usd" },
  ]);
  log(`KEEPER ENV TOKENS=${tokens} POOL_FROM_BLOCK=${fromBlock}`);
  status.stage = "keeper + scenario";
  startTwapUpdater(provider, d.hypeTwap);
  startKeeper(d.credit, tokens, { POOL_ADDRESS: d.pool, POOL_FROM_BLOCK: String(fromBlock) });
  await new Promise((r) => setTimeout(r, 10000));
  const out = await run("npx", ["hardhat", "run", "scripts/rehearsal-scenario.js", "--network", NETWORK], contracts, { DEPLOYMENT_FILE: file });
  status.scenario = out.split("\n").filter((l) => /^\s*\d\.|^\s{3}\S|HYPE mark/.test(l));
  status.stage = "keeper";
  log("SCENARIO DONE");
}

main().catch((e) => {
  status.errors.push(e.message);
  status.stage = "failed";
  log(`FAILED ${e.stack}`);
  refuse();
});
