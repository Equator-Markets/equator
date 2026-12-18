// Equator watcher (audit 3, fix plan v7 change 6). A separate service, on another host than the keeper: it keeps
// route B working while the keeper is down, and says what the keeper can't say about itself.
//
//   - Arms route B. For each token with PriceModule.routeB on (WHYPE), it calls armFallback(token) from its own
//     wallet as soon as the last keeper heartbeat is KEEPER_SILENCE (3 minutes) old, and again every minute while the
//     keeper stays silent, so the arm never lapses in a real outage (an arm lapses 3 minutes after its last call).
//   - Alerts when a route arms, when a liquidation goes through route B (it leaves the route armed: every keeper price
//     the Pool or Credit uses clears it), on a K–F gap past the token's band, on a stuck F (unchanged for
//     STUCK_F_MS while K moved more than the band below it), on a feed answer close to its feedMaxAge, while a token
//     with route B off (KNTQ) has "K alone" on with F valid, and on low balances: its own wallet, the keeper's
//     signing and heartbeat wallets (HYPE), and the keeper's backstop USDC.
//   - Alerts when open debt gets close to a cap: each Pool market's debt against its cap, and Credit's outstanding
//     threshold loans against their total cap, at CAP_WARN_BPS (default 80% and 95%). It says once when the debt
//     falls back under the first level. At the cap, new borrows are refused; repays and liquidations still work.
//   - Alerts on every owner action (fix review of audit 3, plan section 11). The four contracts are owned by the
//     OwnerTimelock: a listing, a feed, a loan-to-value limit, a rate or a fee waits 24 hours between `schedule` and
//     `execute`. The 24 hours are only worth something if somebody is told, so every Scheduled event is alerted with
//     the call in words and the time it can run from, again when it becomes ready, and when it is executed or
//     cancelled. Instant calls (pause, delisting, the price switches) are alerted too, and so is every change of the
//     price signer (KeeperSignerSet), after which the new signer cannot price a liquidation alone for 24 hours.
//   - Alerts while route B is open on a RedStone answer older than ROUTE_B_WARN_AGE (60 s).
//   - Compares RedStone's USDC answer with a market USDC rate from two independent sources while the keeper has
//     been silent for KEEPER_SILENCE or route B is armed or open (ZC-M-35: route B divides a dated WHYPE answer by
//     an undated USDC answer). It alerts at 1% apart, and at 2% tells the Safe to turn route B off.
//   - Every reading has three states: a problem, fine, or unknown. A value that could not be read is reported as
//     unknown on /health and never as fine (ZC-I-07, ZC-I-14). Old feed answers go to the alert webhook too.
//   - GET /health: 503 with the reasons while any of those holds, or while the chain or the keeper can't be read.
//
// Env:
//   RPC_URL            Elysium RPC
//   PRICE_MODULE       PriceModule address
//   POOL_ADDRESS       optional EquatorPool (its Liquidated events)
//   CREDIT_ADDRESS     optional EquatorCredit (its LoanLiquidated events)
//   TOKENS             JSON array of the tokens to watch: [{"address":"0x..","name":"WHYPE"}, ...] (not the pegged USDC)
//   WATCHER_PK         the watcher's own key: sends armFallback, holds a little HYPE
//   KEEPER_URL         the keeper's base URL, for K (GET /prices); optional, without it no gap or stuck-F alerts
//   KEEPER_ADDRESS     the keeper's signing wallet; HEARTBEAT_ADDRESS its heartbeat wallet (default KEEPER_ADDRESS)
//   USDC_ADDRESS       the Pool's asset, for the keeper's backstop balance
//   MIN_GAS            HYPE under which a wallet is alerted, default 0.5 (the watcher's own: MIN_GAS_WATCHER, 0.05)
//   BACKSTOP_MIN_USDC  backstop USDC (whole units) under which it is alerted, default 1
//   ALERT_WEBHOOK      Slack/Discord-compatible webhook ({text, content}); an alert that does not arrive is sent again
//   POLL_MS            default 15000
//   STUCK_F_MS         default 300000
//   FEED_AGE_WARN      share of feedMaxAge at which a feed answer is alerted as old, default 0.8
//   CAP_WARN_BPS       cap levels to alert at, in bps of the cap, default "8000,9500"
//   PORT               default 8081
//   FROM_BLOCK         first block to read liquidation and owner events from (default: the head at start)
//   TIMELOCK_ADDRESS   the OwnerTimelock that owns the four contracts; /health reports a problem while PriceModule's
//                      owner is a timelock and this is not set to it
//   OTC_ADDRESS        optional EquatorOTC, only to name it in the owner alerts
//   ROUTE_B_WARN_AGE   seconds, default 60
//   USDC_RATE_SOURCES  JSON array of {name,url,path}: where to read a market USDC/USD rate (default Kraken, Bitstamp)
//   USDC_WARN_BPS      default 100; USDC_OFF_BPS default 200

import http from "node:http";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";

export const PM_ABI = [
  "function config(address) view returns (tuple(bool enabled,bool keeper,uint8 decimals,uint16 maxDeviationBps,address feed,uint32 feedMaxAge))",
  "function feedPrice(address) view returns (uint256)",
  "function usdToken() view returns (address)",
  "function routeB(address) view returns (bool)",
  "function keeperAlone(address) view returns (bool)",
  "function feedOff(address) view returns (bool)",
  "function lastKeeperAlive(address) view returns (uint64)",
  "function fallbackArmedAt(address) view returns (uint64)",
  "function lastArmCall(address) view returns (uint64)",
  "function fallbackAllowed(address) view returns (bool)",
  "function KEEPER_SILENCE() view returns (uint64)",
  "function ARM_DELAY() view returns (uint64)",
  "function armFallback(address token)",
  "function owner() view returns (address)",
  "event KeeperSignerSet(address signer)",
];
export const TIMELOCK_ABI = [
  "function DELAY() view returns (uint64)",
  "event Scheduled(bytes32 indexed id, address indexed target, bytes data, uint256 readyAt)",
  "event Executed(bytes32 indexed id, address indexed target, bytes data)",
  "event Cancelled(bytes32 indexed id)",
  "event Instant(address indexed target, bytes data)",
];
/** Every owner function of PriceModule, the Pool, Credit and the OTC, to say a timelock call in words. */
export const OWNER_CALLS = new ethers.Interface([
  "function configureToken(address token, (bool enabled, bool keeper, uint8 decimals, uint16 maxDeviationBps, address feed, uint32 feedMaxAge) c)",
  "function configurePegged(address token, uint8 decimals, uint16 maxDeviationBps, address feed, uint32 feedMaxAge)",
  "function setUsdToken(address token)",
  "function disableToken(address token)",
  "function setKeeperSigner(address s)",
  "function setKeeperMaxAge(uint64 age)",
  "function setRouteB(address token, bool on)",
  "function setKeeperAlone(address token, bool on)",
  "function setFeedOff(address token, bool on)",
  "function setMarket(address coll, uint16 maxLtv, uint16 liqLtv, uint16 targetLtv, uint16 backstopLtv, uint16 bonus, uint256 cap)",
  "function disableMarket(address coll)",
  "function setLiquidationsPaused(address coll, bool paused_)",
  "function reallocate(address from, address to, uint256 amount)",
  "function setCurve((uint64 baseBps, uint64 kinkRateBps, uint64 maxRateBps, uint64 kinkUtilBps) c)",
  "function setReserve(uint256 reserveBps_, uint256 safetyShareBps_, address feeRecipient_)",
  "function setMinDebt(uint256 minDebt_)",
  "function setKeeper(address keeper_, address backstopReceiver_)",
  "function impairMarket(address coll)",
  "function pause()",
  "function unpause()",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "function renounceOwnership()",
  "function setAllowedTokens(address[] tokens, bool allowed)",
  "function setThresholdToken(address collToken, uint16 maxBps)",
  "function setFee(uint16 feeBps_, address feeRecipient_)",
  "function setInterestFee(uint16 bps)",
  "function setMinPrincipal(address loanToken, uint256 amount)",
  "function setCaps(address loanToken, uint256 perLoan, uint256 total)",
]);
const FEED_ABI = ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"];
const POOL_ABI = [
  "function marketDebt(address) view returns (uint256)",
  "function markets(address) view returns (bool enabled,uint16 maxLtvBps,uint16 liqLtvBps,uint16 targetLtvBps,uint16 backstopLtvBps,uint16 bonusBps,uint8 decimals,uint256 cap,uint256 debtScaled,uint256 collateral,uint256 allocated,uint256 borrowIndex,uint64 lastAccrual)",
  "event Liquidated(address indexed coll, address indexed borrower, address indexed liquidator, uint256 repaid, uint256 seized, uint256 bonusBps, bool backstop)"];
const CREDIT_ABI = [
  "function thresholdOutstanding(address) view returns (uint256)",
  "function totalCap(address) view returns (uint256)",
  "event LoanLiquidated(uint256 indexed loanId, uint256 toLender, uint256 toBorrower, uint256 collPrice, uint256 loanPrice)",
  "function getLoan(uint256) view returns (tuple(address borrower,address lender,uint64 start,uint8 status,tuple(address loanToken,address collToken,uint256 principal,uint256 collateral,uint32 aprBps,uint32 duration,uint16 thresholdBps,uint16 bonusBps) t))",
];

/**
 * Whether the watcher calls armFallback for a token now. `nowS` and the on-chain times in seconds, `lastTryMs` and
 * `nowMs` in ms. The call is allowed only after KEEPER_SILENCE without a heartbeat (it reverts before), and it keeps
 * the arm alive when repeated within KEEPER_SILENCE: the watcher repeats it every `everyMs`.
 */
export function shouldArm({ routeB, lastAlive, nowS, silenceS = 180, lastTryMs, nowMs, everyMs = 60_000 }) {
  if (!routeB) return false;
  if (nowS <= Number(lastAlive) + silenceS) return false;
  return nowMs - (lastTryMs ?? 0) >= everyMs;
}

/**
 * The stuck-F rule (the mirror of the keeper's stuck-K rule): F has not changed for `stuckMs` while K moved more
 * than the band below it. A live relayer pushes on every 0.5% move, so that F is likely stuck, and max(K, F) holds
 * liquidations of the token. track(token, { f, k, at, bandBps }) -> { stuck, since }. f, k: bigint, 18 decimals.
 */
export function makeStuckF(stuckMs) {
  const st = new Map(); // token -> { f, since, kAtStart }
  return {
    track(token, { f, k, at, bandBps }) {
      let s = st.get(token);
      if (!f || f === 0n) return st.delete(token), { stuck: false };
      if (!s || s.f !== f) {
        s = { f, since: at, kAtStart: k };
        st.set(token, s);
        return { stuck: false, since: at };
      }
      if (!k || at - s.since < stuckMs || !bandBps) return { stuck: false, since: s.since };
      const fallBps = k < f ? ((f - k) * 10000n) / f : 0n;
      return { stuck: fallBps > bandBps, since: s.since, fallBps };
    },
  };
}

/** Gap between K and F in bps of the lower one; 0n when either is missing. */
/** The highest of `levels` (bps of the cap) that `used` has reached, or 0. A zero cap means none is set. */
export function capLevel(used, cap, levels = [8000, 9500]) {
  if (!cap || cap === 0n) return 0;
  const bps = Number((used * 10000n) / cap);
  return levels.filter((l) => bps >= l).reduce((a, b) => Math.max(a, b), 0);
}

export function gapBps(k, f) {
  if (!k || !f || k === 0n || f === 0n) return 0n;
  const [lo, hi] = k < f ? [k, f] : [f, k];
  return ((hi - lo) * 10000n) / lo;
}

/**
 * A call the owner sends through the timelock, in words: "EquatorPool.setCurve((100, 800, 5000, 8000))". `names`
 * maps an address to a name, for the target and for address arguments. A call this file does not know is shown by
 * its selector, never left out.
 */
export function describeCall(target, data, names = {}) {
  const nameOf = (a) => names[String(a).toLowerCase()] ?? a;
  const show = (v) => {
    if (typeof v === "string" && ethers.isAddress(v)) return String(nameOf(v));
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v) || (v && typeof v === "object" && typeof v.toArray === "function")) return `(${Array.from(v).map(show).join(", ")})`;
    return String(v);
  };
  let call;
  try {
    const p = OWNER_CALLS.parseTransaction({ data });
    call = p ? `${p.name}(${Array.from(p.args).map(show).join(", ")})` : null;
  } catch {
    call = null;
  }
  return `${nameOf(target)}.${call ?? `call ${String(data).slice(0, 10)} (a function this watcher does not know; data ${data})`}`;
}

/** The alert for one timelock or signer event. Pure, for the tests. `e` is {name, target, data, readyAt, id, signer, tx}. */
export function ownerEventText(e, names = {}, known = null) {
  const what = e.target && e.data ? describeCall(e.target, e.data, names) : known ?? `the call with id ${e.id}`;
  const when = (s) => new Date(Number(s) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const tx = e.tx ? ` Tx ${e.tx}` : "";
  if (e.name === "Scheduled") return `Equator watcher: OWNER CALL SCHEDULED through the timelock: ${what}. It can run from ${when(e.readyAt)} (24 hours of notice) and can be cancelled until then. If the team did not send this, the Safe is not the team's any more: tell users, withdraw, and cancel it if you still can.${tx}`;
  if (e.name === "Ready") return `Equator watcher: the scheduled owner call ${what} can run from now (${when(e.readyAt)}).`;
  if (e.name === "Executed") return `Equator watcher: the scheduled owner call ${what} was executed.${tx}`;
  if (e.name === "Cancelled") return `Equator watcher: the scheduled owner call ${what} was cancelled.${tx}`;
  if (e.name === "Instant") return `Equator watcher: owner call at once through the timelock: ${what}.${tx}`;
  if (e.name === "KeeperSignerSet") return `Equator watcher: THE PRICE SIGNER WAS CHANGED to ${e.signer}. For 24 hours it cannot price a liquidation alone: while RedStone is off or has no answer, WHYPE liquidations wait. If the team did not send this, pause the Pool and Credit now.${tx}`;
  return `Equator watcher: owner event ${e.name}.${tx}`;
}

/**
 * RedStone's USDC answer against a market USDC rate (ZC-M-35). `feedUsd` and each source are USD per USDC as
 * numbers; a source that could not be read is null. The worst source counts. With no readable source, or no feed
 * answer, the state is "unknown", never "fine".
 */
export function usdcCheck(feedUsd, sources, warnBps = 100, offBps = 200) {
  const ok = (sources ?? []).filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0);
  if (!(typeof feedUsd === "number" && Number.isFinite(feedUsd) && feedUsd > 0) || ok.length === 0) return { state: "unknown", devBps: null, sources: ok.length };
  const devBps = Math.round(Math.max(...ok.map((m) => Math.abs(feedUsd / m - 1) * 10000)));
  return { state: devBps >= offBps ? "off" : devBps >= warnBps ? "warn" : "fine", devBps, sources: ok.length };
}

/** A value inside a JSON answer by a dotted path ("result.USDCUSD.c.0"), as a number, or null. */
export function pick(json, path) {
  let v = json;
  for (const k of String(path).split(".")) v = v == null ? undefined : v[k];
  const n = Number(v);
  return v == null || v === "" || !Number.isFinite(n) ? null : n;
}

/** The problems /health reports, from one round of readings. Pure, for the tests. */
export function problemsOf(r) {
  const out = [];
  for (const t of r.tokens ?? []) {
    if (t.armed) out.push(`${t.name}: route B armed${t.open ? " and open" : ""} (keeper silent ${t.silentS}s)`);
    if (t.fState === "unknown") out.push(`${t.name}: F could not be read (unknown, not fine)`);
    else if (t.fValid === false) out.push(`${t.name}: no valid F`);
    if (t.gapState === "unknown") out.push(`${t.name}: no keeper price to compare with F (gap unknown, not fine)`);
    if (t.routeBOld) out.push(`${t.name}: route B is open on a RedStone answer ${t.routeBOld}s old`);
    if (t.gapBps > t.bandBps && t.bandBps > 0n) out.push(`${t.name}: K and F ${Number(t.gapBps) / 100}% apart`);
    if (t.stuckF) out.push(`${t.name}: F unchanged for ${Math.round(t.stuckForS)}s while K fell ${Number(t.fallBps) / 100}% under it`);
    if (t.kAloneWithF) out.push(`${t.name}: "K alone" is on with route B off and F valid; turn it off when the outage is over`);
    if (t.feedOff) out.push(`${t.name}: "feed off" is on`);
    for (const f of t.oldFeeds ?? []) out.push(`${t.name}: ${f}`);
  }
  if (r.usdc?.state === "unknown") out.push("USDC market rate could not be compared with RedStone's answer (unknown, not fine)");
  if (r.usdc?.state === "warn" || r.usdc?.state === "off") out.push(`RedStone's USDC answer is ${r.usdc.devBps / 100}% from the market rate${r.usdc.state === "off" ? ": turn route B off" : ""}`);
  for (const w of r.lowWallets ?? []) out.push(w);
  for (const e of r.errors ?? []) out.push(e);
  return out;
}

/** One POST to the webhook, with a timeout: a webhook that hangs can't hold the queue for long. */
const postAlert = (webhook, text) => fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(5000) });

/**
 * The alert sender. `send` returns at once and nothing waits on it. Alerts leave one at a time, in the order they were
 * raised, and one that did not arrive is sent again before the next: after a refused connection or a timeout, and after
 * an answer of 408, 429 or 5xx (a rate limit counts as not arrived, and its Retry-After is kept, up to `maxMs`). The
 * waits double from `baseMs`. An alert is given up after `tries` attempts, or at once on another 4xx (the webhook
 * itself is wrong, and trying again would only hold the ones behind it); it is then counted in `lost` and logged, and
 * /health shows the count. With more than `maxQueue` waiting, the oldest waiting one is dropped and counted too.
 */
export function makeAlerts({ webhook, post = postAlert, wait = sleep, log = console.error, tries = 5, baseMs = 1000, maxMs = 30_000, maxQueue = 500 }) {
  const queue = [];
  const state = { queued: 0, lost: 0, lastLostAt: null };
  let running = null;
  const lose = (text, why) => {
    state.lost++;
    state.lastLostAt = Date.now();
    log(`alert lost (${why}): ${text}`);
  };
  const one = async (text) => {
    for (let i = 1; ; i++) {
      let why;
      let after = 0;
      try {
        const r = await post(webhook, text);
        r.body?.cancel?.().catch(() => {});
        if (r.ok) return;
        why = `HTTP ${r.status}`;
        if (r.status !== 408 && r.status !== 429 && r.status < 500) return lose(text, why);
        after = Number(r.headers?.get?.("retry-after")) * 1000 || 0;
      } catch (e) {
        why = e.message;
      }
      if (i >= tries) return lose(text, `${why}, ${tries} tries`);
      log(`alert failed (${why}), try ${i} of ${tries}`);
      await wait(Math.min(maxMs, Math.max(after, baseMs * 2 ** (i - 1))));
    }
  };
  const run = async () => {
    while (queue.length) {
      await one(queue[0]);
      queue.shift();
      state.queued = queue.length;
    }
    running = null;
  };
  return {
    state,
    send(text) {
      if (!webhook) return;
      if (queue.length >= maxQueue) lose(queue.splice(1, 1)[0], "too many waiting");
      queue.push(text);
      state.queued = queue.length;
      running ??= run();
    },
    /** Resolves when nothing is waiting. For the tests. */
    idle: () => running ?? Promise.resolve(),
  };
}

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === "") throw new Error(`missing env ${k}`);
  return v;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const fr = new ethers.FetchRequest(env("RPC_URL"));
  fr.timeout = 10_000;
  // One call per request: the public Elysium RPC rate-limits the calls inside a JSON-RPC batch, and a refused one
  // comes back as "missing revert data", failing the whole round.
  const provider = new ethers.JsonRpcProvider(fr, undefined, { cacheTimeout: -1, batchMaxCount: 1 });
  const wallet = new ethers.Wallet(env("WATCHER_PK"), provider);
  const pm = new ethers.Contract(env("PRICE_MODULE"), PM_ABI, wallet);
  const tokens = JSON.parse(env("TOKENS")).map((t) => ({ ...t, address: ethers.getAddress(t.address) }));
  const pool = process.env.POOL_ADDRESS ? new ethers.Contract(process.env.POOL_ADDRESS, POOL_ABI, provider) : null;
  const credit = process.env.CREDIT_ADDRESS ? new ethers.Contract(process.env.CREDIT_ADDRESS, CREDIT_ABI, provider) : null;
  const keeperUrl = process.env.KEEPER_URL?.replace(/\/$/, "");
  const keeperAddr = process.env.KEEPER_ADDRESS;
  const beatAddr = process.env.HEARTBEAT_ADDRESS || keeperAddr;
  const usdc = process.env.USDC_ADDRESS ? new ethers.Contract(process.env.USDC_ADDRESS, ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"], provider) : null;
  const minGas = ethers.parseEther(env("MIN_GAS", "0.5"));
  const minGasWatcher = ethers.parseEther(env("MIN_GAS_WATCHER", "0.05"));
  const backstopMin = Number(env("BACKSTOP_MIN_USDC", "1"));
  const pollMs = Number(env("POLL_MS", "15000"));
  const feedAgeWarn = Number(env("FEED_AGE_WARN", "0.8"));
  const webhook = process.env.ALERT_WEBHOOK;
  const tl = process.env.TIMELOCK_ADDRESS ? new ethers.Contract(process.env.TIMELOCK_ADDRESS, TIMELOCK_ABI, provider) : null;
  const routeBWarnAge = Number(env("ROUTE_B_WARN_AGE", "60"));
  const usdcWarnBps = Number(env("USDC_WARN_BPS", "100"));
  const usdcOffBps = Number(env("USDC_OFF_BPS", "200"));
  const rateSources = JSON.parse(env("USDC_RATE_SOURCES", JSON.stringify([
    { name: "Kraken", url: "https://api.kraken.com/0/public/Ticker?pair=USDCUSD", path: "result.USDCUSD.c.0" },
    { name: "Bitstamp", url: "https://www.bitstamp.net/api/v2/ticker/usdcusd/", path: "last" },
  ])));
  // names for the owner alerts
  const names = { [String(pm.target).toLowerCase()]: "PriceModule" };
  if (pool) names[String(pool.target).toLowerCase()] = "EquatorPool";
  if (credit) names[String(credit.target).toLowerCase()] = "EquatorCredit";
  if (process.env.OTC_ADDRESS) names[process.env.OTC_ADDRESS.toLowerCase()] = "EquatorOTC";
  if (process.env.USDC_ADDRESS) names[process.env.USDC_ADDRESS.toLowerCase()] = "USDC";
  for (const t of tokens) names[t.address.toLowerCase()] = t.name;
  /** Calls scheduled in the timelock and not yet executed or cancelled, by id (since FROM_BLOCK). */
  const scheduled = new Map();
  const timelockOf = {};
  const silenceS = Number(await pm.KEEPER_SILENCE());
  const delayS = Number(await pm.ARM_DELAY());

  const alerts = makeAlerts({ webhook });
  const alert = (text) => {
    console.log(text);
    alerts.send(text);
  };
  const said = new Map();
  const alertEvery = (key, everyMs, text) => {
    if (Date.now() - (said.get(key) ?? 0) < everyMs) return;
    said.set(key, Date.now());
    alert(text);
  };
  /** An alert that also says once when its condition ends. */
  const on = new Set();
  const condition = (key, active, text, endText, everyMs = 600_000) => {
    if (active) {
      if (!on.has(key)) on.add(key), said.delete(key);
      alertEvery(key, everyMs, text);
    } else if (on.has(key)) {
      on.delete(key);
      if (endText) alert(endText);
    }
  };

  const stuckF = makeStuckF(Number(env("STUCK_F_MS", "300000")));
  const armTried = {};
  let fromBlock = process.env.FROM_BLOCK ? Number(process.env.FROM_BLOCK) : await provider.getBlockNumber();
  let last = { ok: false, problems: ["starting"], at: 0 };
  const usdcDec = usdc ? Number(await usdc.decimals()) : 6;
  const capLevels = env("CAP_WARN_BPS", "8000,9500").split(",").map(Number).sort((a, b) => a - b);
  const capWas = {};
  /** Alert when the debt reaches a higher level of its cap, and once when it falls back under the first level. */
  const capCheck = (key, label, used, cap) => {
    const lvl = capLevel(used, cap, capLevels);
    const was = capWas[key] ?? 0;
    const fmt = (x) => Number(ethers.formatUnits(x, usdcDec)).toLocaleString("en-US", { maximumFractionDigits: 0 });
    const pct = cap > 0n ? Number((used * 10000n) / cap) / 100 : 0;
    if (lvl > was) alert(`Equator watcher: ${label} is at ${pct}% of its cap (${fmt(used)} of ${fmt(cap)} USDC). At the cap, new borrows are refused; the Safe can raise it with ${key.startsWith("pool") ? "setMarket" : "setCaps"}.`);
    else if (lvl === 0 && was > 0) alert(`Equator watcher: ${label} is back under ${capLevels[0] / 100}% of its cap (${fmt(used)} of ${fmt(cap)} USDC).`);
    capWas[key] = lvl;
    return { label, usedUsdc: Number(ethers.formatUnits(used, usdcDec)), capUsdc: Number(ethers.formatUnits(cap, usdcDec)), pct };
  };

  const round = async () => {
    const errors = [];
    let usdcState = null;
    const head = await provider.getBlock("latest");
    const nowS = Math.max(Number(head.timestamp), Math.floor(Date.now() / 1000));
    let kPrices = {};
    if (keeperUrl) {
      try {
        const j = await (await fetch(`${keeperUrl}/prices`, { signal: AbortSignal.timeout(5000) })).json();
        kPrices = Object.fromEntries(Object.entries(j.prices ?? {}).map(([a, p]) => [ethers.getAddress(a), BigInt(p.price)]));
      } catch (e) {
        errors.push(`keeper /prices not readable (${e.message})`);
      }
    }
    const rows = [];
    for (const t of tokens) {
      const [cfg, fRead, routeB, kAlone, fOff, alive, armedAt, lastCall, open] = await Promise.all([
        pm.config(t.address), pm.feedPrice(t.address).catch((e) => (e.code === "CALL_EXCEPTION" ? 0n : null)), pm.routeB(t.address), pm.keeperAlone(t.address), pm.feedOff(t.address),
        pm.lastKeeperAlive(t.address), pm.fallbackArmedAt(t.address), pm.lastArmCall(t.address), pm.fallbackAllowed(t.address),
      ]);
      // null: the read failed for a reason that is not the contract's answer, so F is unknown, not "invalid"
      const fState = fRead === null ? "unknown" : fRead > 0n ? "valid" : "invalid";
      const f = fRead ?? 0n;
      const bandBps = BigInt(cfg.maxDeviationBps);
      const silentS = nowS - Number(alive);
      const armed = Number(armedAt) !== 0 && nowS <= Number(lastCall) + silenceS;
      // arm route B
      if (shouldArm({ routeB, lastAlive: alive, nowS, silenceS, lastTryMs: armTried[t.address], nowMs: Date.now() })) {
        armTried[t.address] = Date.now();
        try {
          const tx = await pm.armFallback(t.address);
          await tx.wait(1, 30_000);
          console.log(`armFallback ${t.name}: ${tx.hash}`);
        } catch (e) {
          errors.push(`armFallback ${t.name} failed (${e.shortMessage ?? e.message})`);
        }
      }
      condition(`armed:${t.address}`, armed, `Equator watcher: route B of ${t.name} is armed; the keeper has been silent for ${silentS}s. It opens ${delayS}s after the arm, at RedStone's first push after it.`, `Equator watcher: route B of ${t.name} is closed again (a keeper price landed).`);
      // the feed answers' ages: the token's and the USD token's
      const oldFeeds = [];
      const ageOf = async (label, feed, maxAge) => {
        if (feed === ethers.ZeroAddress) return null;
        try {
          const [, , , updatedAt] = await new ethers.Contract(feed, FEED_ABI, provider).latestRoundData();
          const age = nowS - Number(updatedAt);
          if (age > Number(maxAge) * feedAgeWarn) oldFeeds.push(`${label} answer is ${Math.round(age / 60)} min old (limit ${Math.round(Number(maxAge) / 60)} min)`);
          return age;
        } catch (e) {
          oldFeeds.push(`${label} feed not readable (age unknown, not fine)`);
          return null;
        }
      };
      const fAge = await ageOf(`${t.name}'s RedStone`, cfg.feed, cfg.feedMaxAge);
      condition(`oldfeed:${t.address}`, oldFeeds.length > 0, `Equator watcher: ${oldFeeds.join("; ")}.`, `Equator watcher: ${t.name}'s RedStone answer is fresh again.`, 1_800_000);
      // route B open on an old answer: liquidations through it use a WHYPE price that is that old
      const routeBOld = open && (fAge === null || fAge > routeBWarnAge) ? (fAge ?? "an unknown number of ") : 0;
      condition(`routebold:${t.address}`, !!routeBOld, `Equator watcher: route B of ${t.name} is open and RedStone's answer is ${routeBOld}s old (over ${routeBWarnAge}s). A liquidation through route B now uses that price.`, null, 300_000);
      const k = kPrices[t.address];
      const gap = gapBps(k, f);
      // a keeper that answers /prices without this token: the gap is unknown, not zero
      const gapState = keeperUrl && !k && cfg.keeper && fState === "valid" && !errors.length ? "unknown" : "known";
      const sf = stuckF.track(t.address, { f, k, at: Date.now(), bandBps });
      const kAloneWithF = kAlone && !routeB && f > 0n;
      condition(`gap:${t.address}`, bandBps > 0n && gap > bandBps, `Equator watcher: ${t.name} K $${k ? ethers.formatUnits(k, 18) : "?"} and F $${ethers.formatUnits(f, 18)} are ${Number(gap) / 100}% apart, past the ${Number(bandBps) / 100}% band.`, `Equator watcher: ${t.name} K and F agree again.`);
      condition(`stuckf:${t.address}`, sf.stuck, `Equator watcher: ${t.name}'s F has not changed for ${Math.round((Date.now() - sf.since) / 1000)}s while K fell ${Number(sf.fallBps ?? 0n) / 100}% under it. F may be stuck: liquidations of ${t.name} wait. The Safe's lever is "feed off" (with "K alone" for a token that has it off).`, `Equator watcher: ${t.name}'s F moves again.`);
      condition(`kalone:${t.address}`, kAloneWithF, `Equator watcher: ${t.name} has "K alone" on while its F is valid. Turn it off if the RedStone outage is over.`, null, 3_600_000);
      condition(`nof:${t.address}`, f === 0n, `Equator watcher: ${t.name} has no valid F. Opens of it are refused; it liquidates at K only if "K alone" is on.`, `Equator watcher: ${t.name} has a valid F again.`);
      rows.push({ name: t.name, bandBps, routeB, armed, open, silentS, fValid: f > 0n, fState, gapState, routeBOld, gapBps: gap, stuckF: sf.stuck, stuckForS: (Date.now() - (sf.since ?? Date.now())) / 1000, fallBps: sf.fallBps ?? 0n, kAloneWithF, feedOff: fOff, oldFeeds });
    }
    // the USD token's feed
    const usdToken = await pm.usdToken();
    if (usdToken !== ethers.ZeroAddress) {
      const c = await pm.config(usdToken);
      const usdFeed = new ethers.Contract(c.feed, FEED_ABI, provider);
      const rd = await usdFeed.latestRoundData().catch(() => null);
      const age = rd ? nowS - Number(rd[3]) : null;
      const oldUsd = age === null ? "USDC's RedStone answer could not be read (age unknown, not fine)" : age > Number(c.feedMaxAge) * feedAgeWarn ? `USDC's RedStone answer is ${Math.round(age / 60)} min old (limit ${Math.round(Number(c.feedMaxAge) / 60)} min): every F goes invalid at the limit` : null;
      if (oldUsd) errors.push(oldUsd);
      condition("oldusd", !!oldUsd, `Equator watcher: ${oldUsd}.`, "Equator watcher: USDC's RedStone answer is fresh again.", 1_800_000);
      // ZC-M-35: route B divides a dated WHYPE answer by this undated USDC answer. While the keeper is silent or a
      // route is armed or open, compare it with the market.
      const need = rows.some((r) => r.routeB && (r.silentS >= silenceS || r.armed || r.open));
      if (need) {
        const feedDec = await usdFeed.decimals().catch(() => null);
        const feedUsd = rd && feedDec !== null ? Number(ethers.formatUnits(rd[1], Number(feedDec))) : null;
        const got = await Promise.all(rateSources.map(async (src) => {
          try {
            return pick(await (await fetch(src.url, { signal: AbortSignal.timeout(5000) })).json(), src.path);
          } catch {
            return null;
          }
        }));
        usdcState = { ...usdcCheck(feedUsd, got, usdcWarnBps, usdcOffBps), feedUsd, market: Object.fromEntries(rateSources.map((x, i) => [x.name, got[i]])) };
        const m = Object.entries(usdcState.market).map(([n, v]) => `${n} ${v ?? "not readable"}`).join(", ");
        condition("usdc:warn", usdcState.state === "warn" || usdcState.state === "off", `Equator watcher: RedStone's USDC answer (${feedUsd}) is ${usdcState.devBps / 100}% from the market rate (${m}) while route B is in play. ${usdcState.state === "off" ? "TURN ROUTE B OFF: the Safe calls setRouteB(token, false) through the timelock, at once." : "At 2% the Safe should turn route B off."}`, "Equator watcher: RedStone's USDC answer and the market rate agree again.", 300_000);
        condition("usdc:unknown", usdcState.state === "unknown", `Equator watcher: route B is in play and the market USDC rate cannot be compared with RedStone's answer (${m}; RedStone ${feedUsd ?? "not readable"}). This is unknown, not fine.`, null, 600_000);
      } else {
        usdcState = null;
        condition("usdc:warn", false, "", "Equator watcher: route B is out of play again; the USDC comparison stops.");
        condition("usdc:unknown", false, "", null);
      }
    } else errors.push("PriceModule has no USD token: no F, no opens");
    // the owner: PriceModule's owner must be the timelock this watcher reads
    try {
      const o = ethers.getAddress(await pm.owner());
      if (timelockOf[o] === undefined) timelockOf[o] = await new ethers.Contract(o, TIMELOCK_ABI, provider).DELAY().then(() => true, (e) => (e.code === "CALL_EXCEPTION" || e.code === "BAD_DATA" ? false : undefined));
      if (tl && o !== ethers.getAddress(tl.target)) errors.push(`PriceModule's owner is ${o}, not the timelock in TIMELOCK_ADDRESS: owner calls are not alerted`);
      else if (!tl && timelockOf[o]) errors.push(`PriceModule's owner ${o} is a timelock and TIMELOCK_ADDRESS is not set: scheduled owner calls are not alerted`);
      else if (!tl && timelockOf[o] === undefined) errors.push("could not read whether PriceModule's owner is a timelock (unknown, not fine)");
    } catch (e) {
      errors.push(`PriceModule's owner not readable (${e.shortMessage ?? e.message})`);
    }
    // balances
    const lowWallets = [];
    const hype = async (label, a, min) => {
      if (!a) return;
      const b = await provider.getBalance(a);
      if (b < min) lowWallets.push(`${label} ${a} holds ${ethers.formatEther(b)} HYPE (under ${ethers.formatEther(min)})`);
    };
    await hype("the watcher's wallet", wallet.address, minGasWatcher);
    await hype("the keeper's signing wallet", keeperAddr, minGas);
    if (beatAddr && beatAddr !== keeperAddr) await hype("the keeper's heartbeat wallet", beatAddr, minGas);
    if (usdc && keeperAddr) {
      const b = await usdc.balanceOf(keeperAddr);
      if (b < ethers.parseUnits(String(backstopMin), usdcDec)) lowWallets.push(`the keeper's backstop holds ${ethers.formatUnits(b, usdcDec)} USDC (under ${backstopMin})`);
    }
    for (const w of lowWallets) alertEvery(`low:${w.split(" holds")[0]}`, 3_600_000, `Equator watcher: ${w}`);
    // open debt against the caps
    const caps = [];
    for (const t of pool ? tokens : []) {
      try {
        const [m, debt] = await Promise.all([pool.markets(t.address), pool.marketDebt(t.address)]);
        if (m.enabled) caps.push(capCheck(`pool:${t.address}`, `the Pool's ${t.name} market`, debt, m.cap));
      } catch (e) {
        errors.push(`Pool cap of ${t.name} not readable (${e.shortMessage ?? e.message})`);
      }
    }
    if (credit && usdc) {
      try {
        const [out, cap] = await Promise.all([credit.thresholdOutstanding(usdc.target), credit.totalCap(usdc.target)]);
        caps.push(capCheck("credit:usdc", "Credit's open threshold loans in USDC", out, cap));
      } catch (e) {
        errors.push(`Credit cap not readable (${e.shortMessage ?? e.message})`);
      }
    }
    // liquidations since the last round: route B when the route was still armed right after it
    const toBlock = head.number;
    if (toBlock >= fromBlock) {
      // owner events first: a failed read fails the round before anything is alerted, and the range is read again
      const own = [];
      if (tl) for (const e of await tl.queryFilter("*", fromBlock, toBlock)) if (e.eventName) own.push({ name: e.eventName, id: e.args.id, target: e.args.target, data: e.args.data, readyAt: e.args.readyAt, tx: e.transactionHash });
      for (const e of await pm.queryFilter(pm.filters.KeeperSignerSet(), fromBlock, toBlock)) own.push({ name: "KeeperSignerSet", signer: e.args.signer, tx: e.transactionHash });
      const evs = [];
      if (pool) for (const e of await pool.queryFilter(pool.filters.Liquidated(), fromBlock, toBlock)) evs.push({ kind: "Pool", coll: ethers.getAddress(e.args.coll), e, what: `${e.args.borrower}, repaid ${e.args.repaid}${e.args.backstop ? " (backstop)" : ""}` });
      if (credit) for (const e of await credit.queryFilter(credit.filters.LoanLiquidated(), fromBlock, toBlock)) {
        const L = await credit.getLoan(e.args.loanId).catch(() => null);
        evs.push({ kind: "Credit", coll: L ? ethers.getAddress(L.t.collToken) : null, e, what: `loan ${e.args.loanId}, ${e.args.toLender} to the lender` });
      }
      for (const v of evs) {
        const t = tokens.find((x) => x.address === v.coll);
        const armedAfter = v.coll ? await pm.fallbackArmedAt(v.coll, { blockTag: v.e.blockNumber }).catch(() => null) : null;
        const routeB = armedAfter !== null && Number(armedAfter) !== 0;
        alert(`Equator watcher: ${v.kind} liquidation of ${t?.name ?? v.coll} ${routeB ? "through route B (no keeper price)" : "with a keeper price"}: ${v.what}, tx ${v.e.transactionHash}`);
      }
      for (const e of own) {
        const known = e.id ? scheduled.get(e.id)?.what : null;
        if (e.name === "Scheduled") scheduled.set(e.id, { what: describeCall(e.target, e.data, names), readyAt: Number(e.readyAt), target: e.target, data: e.data, saidReady: false });
        if (e.name === "Executed" || e.name === "Cancelled") scheduled.delete(e.id);
        alert(ownerEventText(e, names, known));
      }
      fromBlock = toBlock + 1;
    }
    // a scheduled call that has become ready: said once
    for (const [id, c] of scheduled) {
      if (!c.saidReady && nowS >= c.readyAt) {
        c.saidReady = true;
        alert(ownerEventText({ name: "Ready", id, target: c.target, data: c.data, readyAt: c.readyAt }, names));
      }
    }
    const r = { tokens: rows, lowWallets, errors, usdc: usdcState };
    return { ok: problemsOf(r).length === 0, problems: problemsOf(r), at: Date.now(), block: toBlock, tokens: rows.map((x) => ({ ...x, bandBps: Number(x.bandBps), gapBps: Number(x.gapBps), fallBps: Number(x.fallBps) })), caps, usdc: usdcState, timelock: tl ? tl.target : null, scheduled: [...scheduled.values()].map((c) => ({ call: c.what, readyAt: c.readyAt })), alerts: { ...alerts.state }, watcher: wallet.address };
  };

  http
    .createServer((req, res) => {
      if (req.url === "/health") {
        const stale = Date.now() - last.at > 4 * pollMs;
        const h = stale ? { ...last, ok: false, problems: [...last.problems, "watcher has not completed a round recently"] } : last;
        res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json" });
        return res.end(JSON.stringify(h));
      }
      res.writeHead(404).end();
    })
    .listen(Number(env("PORT", "8081")));
  alert(`Equator watcher up: ${wallet.address}, PriceModule ${pm.target}, watching ${tokens.map((t) => t.name).join(", ")}; owner calls of ${tl ? `timelock ${tl.target}` : "no timelock (TIMELOCK_ADDRESS not set)"}`);

  let fails = 0;
  for (;;) {
    const t0 = Date.now();
    try {
      last = await round();
      fails = 0;
    } catch (e) {
      fails++;
      console.error("round failed", e.shortMessage ?? e.message);
      if (fails >= 4) alertEvery("rounds", 600_000, `Equator watcher: ${fails} rounds in a row failed (${e.shortMessage ?? e.message})`);
    }
    await sleep(Math.max(1000, pollMs - (Date.now() - t0)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
