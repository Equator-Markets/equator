// Equator keeper: signs Hyperliquid mark prices, publishes them, and closes threshold loans that reach
// their threshold. Run ONE instance per key: two instances with the same key collide on nonces.
//
// Three loops that never wait on each other:
//   - the signing loop fetches prices and signs them. It needs no RPC, every fetch has a timeout, and each
//     token is signed on its own, so one missing or broken price pauses only that token.
//   - the heartbeat loop sends PriceModule.heartbeat for every signed token each minute, batched in one Multicall3
//     transaction, and arms route B for a token whose keeper price it has stopped (the stuck-K rule).
//   - the work loop scans for loans and positions, checks them and sends liquidations and backstops.
//     Every RPC call, transaction wait and alert has a timeout, and one failure skips only that loan.
//
// Prices (audit 3, fix plan v7): K is the price this keeper signs; F is the token's RedStone answer in USDC
// (PriceModule.feedPrice). The contracts open at min(K, F) and liquidate at max(K, F). No pool is read.
//
// Env:
//   RPC_URL            Elysium RPC (mainnet 99901 or testnet 99801)
//   CREDIT_ADDRESS     EquatorCredit
//   POOL_ADDRESS       optional EquatorPool: the keeper runs the backstop (with its own USDC) past a market's
//                      backstopLtv. GET /loans is the public loan-health feed for outside liquidation bots.
//   POOL_FROM_BLOCK    block to start scanning pool events from (default: 0)
//   KEEPER_PK          signs prices (must match PriceModule.keeperSigner) and sends liquidations
//   TOKENS             JSON array: [{"address":"0x..","hl":"HYPE","market":"perp"|"spot"|"usd"}]
//                      market "usd" is a stablecoin PriceModule prices at $1 (pegged): never signed
//   PORT               HTTP port for /prices, /loans and /health (default 8080)
//   ALERT_WEBHOOK      optional; POSTs {text} on liquidations and errors (Slack/Discord-compatible)
//   POLL_MS            work loop period, default 4000
//   PRICE_MS           signing period, default 5000
//   SCAN_MS            how often to look for new loans and positions, default 30000
//   RPC_TIMEOUT_MS     timeout of one RPC request, default 10000
//   FETCH_TIMEOUT_MS   timeout of one Hyperliquid request, default 4000
//   TX_WAIT_MS         how long to wait for a transaction before treating it as stuck, default 45000
//   MIN_GAS            alert and report unhealthy when the signing wallet, or the heartbeat wallet, holds less HYPE
//                      for gas than this, default 0.5 (about a week of one-minute heartbeats)
//   BACKSTOP_MAX       most USDC (whole units) the backstop spends on one position, default: all it holds
//   BACKSTOP_MIN_USDC  /health reports the backstop unfunded under this much USDC (whole units), default BACKSTOP_MAX or 1
//   STATE_FILE         where the scan cursors are kept across restarts (default .keeper-state.json; put it on a
//                      persistent disk so a new container does not read the whole history again)
//   SCAN_BUDGET_MS     most time one loop spends reading history before it checks loans, default 2000
//   SCAN_GRACE_MS      /health reports a history scan that has not caught up after this long, default 900000
//   HOLD_CONFIRM_MS    a price past its band (since the last signed one, or under F) is held this long and signed
//                      only if it holds (default 15000)
//   STUCK_K_MS         a token with route B on stops being signed, heartbeats included, when its K has not changed
//                      for this long while a valid F sits more than its band below K (default 150000); it resumes
//                      as soon as K moves, and the keeper arms route B 3 minutes after its last signature
//   HEARTBEAT_MS       how often PriceModule.heartbeat(token, price) is sent per token, 0 = never (default 60000)
//   HEARTBEAT_RETRY_MS a refused or failed heartbeat is tried again after this long (default 12000)
//   HEARTBEAT_MOVE_BPS a heartbeat also goes out at once when the signed price is this far from the price the last
//                      one carried, 0 = never (default 200): PriceModule values an open no higher than the newest
//                      keeper price it has on chain
//   HEARTBEAT_PK       optional key that sends the heartbeats with its own gas and nonces, so they never queue behind
//                      the keeper's liquidations (anyone may relay the keeper's signature). Default: the keeper's key
//   MULTICALL          Multicall3 address (default 0xcA11bde05977b3631167028862bE2a173976CA11)

import http from "node:http";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A promise that gives up after `ms`: nothing the keeper waits on may hang its loop. */
export const within = (p, ms, what) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: "TIMEOUT" })), ms))]);

/**
 * A start-up read that must not be guessed: tried `tries` times, `waitMs` apart, then thrown, so the keeper exits and
 * its supervisor starts it again. Used where a silent fallback would run the keeper wrongly for the life of the process.
 */
export async function readRetrying(fn, what, { tries = 5, waitMs = 2000 } = {}) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw new Error(`${what} failed ${tries} times (${e.shortMessage ?? e.message}): stopping rather than guessing`);
      console.error(`${what}: ${e.shortMessage ?? e.message}, trying again`);
      await sleep(waitMs);
    }
  }
}

const SIG = "tuple(uint256 price,uint64 timestamp,bytes signature)";
export const CREDIT_ABI = [
  "function prices() view returns (address)",
  "function loanCount() view returns (uint256)",
  "function interestDue(uint256) view returns (uint256)",
  "function getLoan(uint256) view returns (tuple(address borrower,address lender,uint64 start,uint8 status,tuple(address loanToken,address collToken,uint256 principal,uint256 collateral,uint32 aprBps,uint32 duration,uint16 thresholdBps,uint16 bonusBps) t))",
  `function ltvBps(uint256 loanId, ${SIG} kColl, ${SIG} kLoan) view returns (uint256)`,
  `function liquidate(uint256 loanId, ${SIG} kColl, ${SIG} kLoan)`,
];
export const POOL_ABI = [
  "event Borrowed(address indexed coll, address indexed borrower, address to, uint256 amount)",
  "function marketCount() view returns (uint256)",
  "function marketList(uint256) view returns (address)",
  "function markets(address) view returns (bool enabled,uint16 maxLtvBps,uint16 liqLtvBps,uint16 targetLtvBps,uint16 backstopLtvBps,uint16 bonusBps,uint8 decimals,uint256 cap,uint256 debtScaled,uint256 collateral,uint256 allocated,uint256 borrowIndex,uint64 lastAccrual)",
  "function positions(address,address) view returns (uint256 collateral,uint256 debtScaled)",
  "function debtOf(address,address) view returns (uint256)",
  "function liquidationsPaused(address) view returns (bool)",
  "function safetyFund() view returns (uint256)",
  "function asset() view returns (address)",
  "function keeper() view returns (address)",
  `function backstopLiquidate(address coll, address borrower, uint256 maxRepay, ${SIG} kc, ${SIG} kl) returns (uint256,uint256)`,
];
export const PM_ABI = [
  "function keeperMaxAge() view returns (uint64)",
  "function keeperSigner() view returns (address)",
  "function decimalsOf(address) view returns (uint8)",
  "function config(address) view returns (tuple(bool enabled,bool keeper,uint8 decimals,uint16 maxDeviationBps,address feed,uint32 feedMaxAge))",
  `function getPrices(address a, address b, ${SIG} ka, ${SIG} kb) view returns (uint256 pa, uint256 pb)`,
  `function getRiskPrices(address a, address b, ${SIG} ka, ${SIG} kb, bool liquidation) view returns (uint256 pa, uint256 pb)`,
  `function getLiquidationPrices(address a, address b, ${SIG} ka, ${SIG} kb) view returns (uint256 pa, uint256 pb, uint256 paLow)`,
  "function feedPrice(address) view returns (uint256)",
  "function pegged(address) view returns (bool)",
  "function routeB(address) view returns (bool)",
  "function keeperAlone(address) view returns (bool)",
  "function feedOff(address) view returns (bool)",
  `function heartbeat(address token, ${SIG} kp)`,
  // route B: armed by anyone after KEEPER_SILENCE (3 min) without a heartbeat, open ARM_DELAY (2 min) later, and
  // kept alive by a call at least every 3 minutes
  "function armFallback(address token)",
  "function fallbackArmedAt(address) view returns (uint64)",
  "function lastArmCall(address) view returns (uint64)",
  "function lastKeeperAlive(address) view returns (uint64)",
  "function KEEPER_SILENCE() view returns (uint64)",
  "event KeeperHeartbeat(address indexed token, uint64 timestamp, uint256 price)",
];
export const MULTICALL_ABI = [
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
];

const HL = process.env.HL_URL || "https://api.hyperliquid.xyz/info";
const ACTIVE = 1n;
/**
 * A signature is good for a liquidation for 30 s after its timestamp (PriceModule.keeperMaxAge), for a borrow or a
 * loan open for 15 s (OPEN_KEEPER_AGE) and for a heartbeat for 60 s (MAX_KEEPER_AGE). The keeper stops serving one
 * at 12 s, so whatever it serves still opens a loan.
 */
const SIG_LIFE_S = 30;
const SERVE_S = 12;
const BEAT_LIFE_S = 50;
/** A heartbeat sent because the price moved is tried at most this often per token, landed or not. */
const MOVE_BEAT_GAP_MS = 10_000;

/** Hyperliquid mark prices: { HYPE: "67.42", ... } for perps and spot. */
export async function fetchMarks({ spot: wantSpot = true, timeoutMs = Number(process.env.FETCH_TIMEOUT_MS || 4000) } = {}) {
  const post = (type) =>
    fetch(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type }), signal: AbortSignal.timeout(timeoutMs) }).then((r) => {
      if (!r.ok) throw Object.assign(new Error(`hyperliquid ${type} ${r.status}`), { status: r.status });
      return r.json();
    });
  // metaAndAssetCtxs weighs 20 of Hyperliquid's 1200/min budget per IP: only ask for spot when a token needs it.
  // Each request stands on its own (fix review ZC-L-21): a failed spot request leaves the perp marks usable, and
  // the other way round. `failed` names the request that failed; both failing throws.
  const [p, sp] = await Promise.allSettled([
    post("metaAndAssetCtxs"),
    wantSpot ? post("spotMetaAndAssetCtxs") : Promise.resolve([{ universe: [], tokens: [] }, []]),
  ]);
  if (p.status === "rejected" && (sp.status === "rejected" || !wantSpot)) throw p.reason;
  const [meta, ctxs] = p.status === "fulfilled" ? p.value : [{ universe: [] }, []];
  const [smeta, sctxs] = sp.status === "fulfilled" ? sp.value : [{ universe: [], tokens: [] }, []];
  const failed = p.status === "rejected" ? { market: "perp", error: p.reason } : sp.status === "rejected" ? { market: "spot", error: sp.reason } : null;
  const perp = {}, spot = {};
  meta.universe.forEach((a, i) => (perp[a.name] = ctxs[i]?.markPx));
  // Match spot contexts to pairs by their `coin` name (e.g. "@107"), not by array position, and only take
  // pairs quoted in USDC: a token can have several spot pairs, and positions don't line up reliably.
  const byCoin = Object.fromEntries(sctxs.filter((c) => c?.coin).map((c) => [c.coin, c]));
  const tokenName = (idx) => smeta.tokens.find((t) => t.index === idx)?.name ?? smeta.tokens[idx]?.name;
  smeta.universe.forEach((p, i) => {
    const base = tokenName(p.tokens[0]);
    if (!base || tokenName(p.tokens[1]) !== "USDC") return;
    const ctx = byCoin[p.name] ?? (sctxs[i]?.coin === undefined ? sctxs[i] : undefined);
    if (ctx?.markPx && !spot[base]) spot[base] = ctx.markPx;
  });
  return { perp, spot, failed };
}

/** Exact 18-decimal price from a decimal string. */
export const toE18 = (s) => ethers.parseUnits(Number(s).toFixed(12), 18);
/** A mark as an 18-decimal price, or null when it is missing, zero, negative or not a number: those are never signed. */
export const parseMark = (s) => {
  if (s === undefined || s === null || s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  const p = toE18(s);
  return p > 0n ? p : null;
};

/** The empty price: what the contracts expect for a token they don't take a keeper price for. */
export const NONE = { price: 0n, timestamp: 0n, signature: "0x" };
/**
 * A signed price as a call argument. A pegged token (USDC) is priced at $1 and its keeper price is never checked,
 * but EquatorCredit and EquatorPool still record its timestamp (lastKeeperTs). Anyone can send one call with a junk
 * USDC price dated far in the future, and every later call carrying a real USDC signature then reverts
 * OldKeeperPrice. So pegged tokens always get the empty price, which skips that record.
 */
export const txPrice = (sp, pegged) => (pegged || !sp ? NONE : { price: sp.price, timestamp: sp.timestamp, signature: sp.signature });
/** What GET /prices serves: no pegged tokens, so the app and outside liquidators send the empty price for them. */
export const publicPrices = (signed, isPegged) => Object.fromEntries(Object.entries(signed).filter(([a]) => !isPegged(a)));

export function digest(chainId, pm, token, price, ts) {
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "address", "uint256", "uint64"],
      ["EQUATOR_PRICE_V1", chainId, pm, token, price, ts]
    )
  );
  return ethers.getBytes(inner); // signMessage adds the EIP-191 prefix the contract expects
}

/** LTV in bps from keeper prices: debt value / collateral value. */
export function ltvBps({ debt, loanDec, pLoan, coll, collDec, pColl }) {
  const debtUsd = (debt * pLoan) / 10n ** BigInt(loanDec);
  const collUsd = (coll * pColl) / 10n ** BigInt(collDec);
  return collUsd === 0n ? 0n : (debtUsd * 10000n) / collUsd;
}

/** Backoff for a loan or position the keeper keeps finding due while the contract says it is not: 30 s, doubling to 5 min. */
export function makeBackoff(now = Date.now, baseMs = 30_000, capMs = 300_000) {
  const m = new Map(); // key -> { n, until, ltv }
  return {
    skip: (key, ltv) => {
      const b = m.get(key);
      if (!b) return false;
      // it got clearly worse: look again at once
      if (ltv !== undefined && ltv >= b.ltv + 100n) return m.delete(key), false;
      return now() < b.until;
    },
    refused: (key, ltv) => {
      const n = (m.get(key)?.n ?? 0) + 1;
      m.set(key, { n, until: now() + Math.min(capMs, baseMs * 2 ** (n - 1)), ltv: ltv ?? 0n });
    },
    clear: (key) => m.delete(key),
    size: () => m.size,
  };
}

/**
 * How far the host clock is from the chain's, in whole seconds, from one transaction of ours: it was sent at
 * `sentAtMs` and seen mined at `minedAtMs` (host clock), in a block stamped `blockTs` (chain clock). The block was
 * made between the two, so a stamp before the send means the host clock is ahead (a positive answer, at least that
 * much), and a stamp after the receipt means it is behind (negative). 0 when the three agree.
 * Fix review ZC-M-30: a signature's age on chain is counted from the keeper's stamp, so a keeper clock that runs
 * ahead makes every signature live that much longer than keeperMaxAge. The keeper adds it to its wait.
 */
export function clockSkewS({ sentAtMs, minedAtMs, blockTs }) {
  const ahead = Math.floor(sentAtMs / 1000) - Number(blockTs);
  if (ahead > 0) return ahead;
  const behind = Number(blockTs) - Math.ceil(minedAtMs / 1000);
  return behind > 0 ? -behind : 0;
}

/**
 * When each token's next PriceModule heartbeat is due (audit ZC-M-02). Route B can be armed after KEEPER_SILENCE
 * (3 minutes) without one, so a heartbeat goes out every minute, is never held back by liquidation work, and one
 * that was refused or failed is tried again within `retryMs` (audit 3, fix plan v7 change 12).
 */
export function makeHeartbeatClock(now = Date.now, everyMs = 60_000, retryMs = 12_000) {
  const at = new Map(); // token -> when the next one is due
  return {
    due: (token) => now() >= (at.get(token) ?? 0),
    sent: (token) => at.set(token, now() + everyMs),
    failed: (token) => at.set(token, now() + retryMs),
  };
}

/** A heartbeat goes out when the clock says so, and at once when the token's route B was armed (ZC-H-02). */
export const heartbeatDue = (clockDue, armed) => !!(clockDue || armed);

/**
 * ZC-M-14, M-19: PriceModule values a borrow, a collateral withdrawal or a loan open no higher than the newest keeper
 * price it has on chain (its last heartbeat). A signature is good for an open for 15 s, so a heartbeat also goes out
 * as soon as the signed price is `moveBps` or more away from the price the last heartbeat carried: an older
 * signature then opens nothing above the newer price. Prices are 18-decimal integers (bigint or decimal string).
 * False while no heartbeat has landed yet (the clock sends the first one at once) and when `moveBps` is 0.
 */
export function movedSince(lastBeatPrice, price, moveBps) {
  if (!lastBeatPrice || !price || !moveBps) return false;
  const a = BigInt(lastBeatPrice), b = BigInt(price);
  if (a <= 0n || b <= 0n) return false;
  return (a > b ? a - b : b - a) * 10000n >= BigInt(moveBps) * (a < b ? a : b);
}

/**
 * Audit 3 change 3, the stuck-K rule, for a token whose mark moves all the time (a Hyperliquid perp mark: WHYPE). A K
 * that has not changed at all for `stuckMs` is taken for a frozen mark or a keeper bug that repeats an old price. The
 * keeper then stops signing the token, heartbeats included, whatever F shows (fix review ZC-M-44): with a valid F,
 * route B takes over at F where it is on; with F invalid or off, liquidations of the token wait, and a frozen mark
 * never prices one alone. It resumes as soon as K moves.
 *
 * track(token, { price, at, feed, bandBps }) -> { stopped, stoppedNow, resumedNow, since, gapBps }
 *   price, feed: bigint (18 decimals); feed 0n or null when F is invalid (only reported, in gapBps: how far a valid
 *   F sits under K). `at`: ms of the read.
 */
export function makeStuckK(stuckMs) {
  const st = new Map(); // token -> { price, since, stopped }
  return {
    track(token, { price, at, feed }) {
      let s = st.get(token);
      if (!s || s.price !== price) {
        const resumedNow = !!s?.stopped;
        s = { price, since: at, stopped: false };
        st.set(token, s);
        return { stopped: false, stoppedNow: false, resumedNow, since: at };
      }
      if (s.stopped) return { stopped: true, stoppedNow: false, resumedNow: false, since: s.since };
      if (at - s.since >= stuckMs) {
        s.stopped = true;
        const gapBps = feed && feed > 0n && feed < price ? ((price - feed) * 10000n) / feed : 0n;
        return { stopped: true, stoppedNow: true, resumedNow: false, since: s.since, gapBps };
      }
      return { stopped: false, stoppedNow: false, resumedNow: false, since: s.since };
    },
    stopped: (token) => !!st.get(token)?.stopped,
    all: () => Object.fromEntries([...st].filter(([, s]) => s.stopped).map(([t, s]) => [t, { since: s.since }])),
  };
}

/**
 * When the keeper arms route B for a token it stopped (audit 3 change 3): KEEPER_SILENCE after its last signature
 * for that token (armFallback reverts before), plus `slackMs` for the chain's clock, then every `everyMs` like the
 * watcher, so the arm never lapses while the keeper is silent.
 */
export function armDue({ lastSigAtMs, lastTryMs, now, silenceMs = 180_000, slackMs = 3_000, everyMs = 60_000 }) {
  if (!lastSigAtMs) return false;
  return now >= lastSigAtMs + silenceMs + slackMs && now - (lastTryMs ?? 0) >= everyMs;
}

/**
 * The outcome of each heartbeat in one Multicall3 aggregate3 transaction (audit 3 change 12): from the transaction's
 * `KeeperHeartbeat` events, by token. A token with no event failed inside the batch.
 */
export function beatResults(receipt, pmInterface, pmAddr, tokens) {
  const ok = new Set();
  for (const log of receipt?.logs ?? []) {
    if (log.address?.toLowerCase() !== pmAddr.toLowerCase()) continue;
    try {
      const ev = pmInterface.parseLog(log);
      if (ev?.name === "KeeperHeartbeat") ok.add(ethers.getAddress(ev.args.token));
    } catch {}
  }
  return Object.fromEntries(tokens.map((t) => [t, ok.has(ethers.getAddress(t))]));
}

/**
 * Audit C-03: a price is held, not signed, when it moved more than the token's band (PriceModule maxDeviationBps)
 * since the last signed price, when it newly sits more than that band under F, the token's RedStone answer in USDC
 * (audit 3 change 5: K is compared with F, never with a pool), or when the keeper has no last signed price to compare
 * it with (after a start, or 600 s without a signature) and no valid F within the band of it (fix review ZC-M-40).
 * While a price is held the last signature is not served, and the token has none (the contracts then refuse to act on
 * it: closed, never a wrong price).
 *
 * A held price is signed only when the reads back it (fix review ZC-M-39, ZC-M-41). The keeper remembers every read
 * of the last minute, held or not. Take the newest read that is at least `confirmMs` old, and the reads from it to
 * this one, at least three. This read is signed when one of two things is true of them:
 *   - that oldest read is within the band of this one, and so are more than half of the reads before this one: the
 *     price has stood at this level for `confirmMs`, give or take one stray read. When reads failed and only three
 *     are left, both earlier ones must agree;
 *   - or none of them is more than the band from the read before it: a steady move, however far it has gone.
 * So a price past the band is signed only `confirmMs` after it was first read at that level, whatever else happened
 * in the hold. A one-read wick is never signed, also when it lands on the read that would have confirmed a move. A
 * mark pushed back to the old price for one read in four neither gets the old price signed nor keeps the market's
 * price from being signed. And after a wick the next read at the old level is signed at once, because that level has
 * the reads of the last `confirmMs` behind it. A price held because it is newly under F, or because there is nothing
 * to compare it with, also waits `confirmMs` from when the hold began.
 *
 * decide(token, { price, at, last, feed, bandBps, maxGapMs, prevAttemptAt, minSinceLastMs })
 *     -> { sign: bool, held?: { since, why }, confirmed?: { since, why, back }, under: bool }
 *   price, last.price, feed: bigint (18 decimals); last: { price, under, at } of the last signed price, or null.
 *   maxGapMs: when the reads stopped for longer than this, the reads from before the gap are forgotten: a price is
 *     confirmed only by reads that kept coming. The gap is measured from `prevAttemptAt`, the keeper's last read
 *     attempt before this read, failed ones included (ZC-L-15: a failed request does not restart a hold, a stopped
 *     keeper does). Default: the last read.
 *   minSinceLastMs: a price more than the band from the last signed one is not signed before the last signature is
 *     this old (ZC-M-30: by then the contracts no longer accept that signature for a liquidation).
 */
export function makeHold(confirmMs) {
  const held = new Map(); // token -> { since, why, moved }
  const seen = new Map(); // token -> { reads: [{ at, price }], lastAt }: every read of the last minute, held or not
  const keepMs = Math.max(4 * confirmMs, 60_000);
  const bps = (a, b) => ((a > b ? a - b : b - a) * 10000n) / (a < b ? a : b);
  const view = (h, s) => ({ since: h.since, why: h.why, reads: s ? s.reads.filter((x) => x.at >= h.since).length : 0 });
  return {
    decide(token, { price, at, last, feed, bandBps, maxGapMs = Infinity, prevAttemptAt, minSinceLastMs = 0 }) {
      const under = !!feed && feed > 0n && price < feed && bps(price, feed) > bandBps;
      let s = seen.get(token);
      if (!s) seen.set(token, (s = { reads: [], lastAt: at }));
      else if (at - Math.max(s.lastAt, prevAttemptAt ?? 0) > maxGapMs) {
        // the reads stopped: what came before the gap confirms nothing, and a hold starts again
        s.reads = [];
        if (held.has(token)) held.get(token).since = at;
      }
      s.lastAt = at;
      s.reads.push({ at, price });
      while (at - s.reads[0].at > keepMs) s.reads.shift();
      if (!bandBps) return held.delete(token), { sign: true, under };
      const moved = !!last && bps(price, BigInt(last.price)) > bandBps;
      let h = held.get(token);
      if (!h) {
        const fBacks = !!feed && feed > 0n && bps(price, feed) <= bandBps;
        const why = moved
          ? `moved ${Number(bps(price, BigInt(last.price))) / 100}% since the last signed price`
          : under && !last?.under
            ? `${Number(bps(price, feed)) / 100}% under RedStone (F)`
            : !last && !fBacks
              ? "the first price after a start or a long gap, with no valid RedStone answer (F) within its band"
              : null;
        if (!why) return { sign: true, under };
        h = { since: at, why, moved };
        held.set(token, h);
      }
      // the newest read that is at least confirmMs old, and the reads from it to this one. When reads failed in
      // between and fewer than three are left, an older read starts the list: it only asks more of the price
      const r = s.reads;
      let q = r.length - 1;
      while (q >= 0 && at - r[q].at < confirmMs) q--;
      while (q > 0 && r.length - q < 3) q--;
      const waited = h.moved || at - h.since >= confirmMs; // a hold that did not begin with a move waits confirmMs too
      const lastOld = !moved || !minSinceLastMs || at - (last.at ?? 0) >= minSinceLastMs;
      if (q >= 0 && r.length - q >= 3 && waited && lastOld) {
        const back = r.slice(q);
        // of the reads before this one, the oldest and more than half agree with it: one stray read in a full list
        // of four or five does not stop it, and with three reads (some failed) both earlier ones must agree
        const earlier = back.slice(0, -1);
        const agree = earlier.filter((x) => bps(x.price, price) <= bandBps).length;
        const stood = bps(back[0].price, price) <= bandBps && 2 * agree > earlier.length;
        const steady = back.every((x, i) => i === 0 || bps(x.price, back[i - 1].price) <= bandBps);
        // back: the hold began with a move and ends with a price inside the band of the last signed one (a wick)
        if (stood || steady) return held.delete(token), { sign: true, under, confirmed: { ...view(h, s), back: h.moved && !moved } };
      }
      return { sign: false, under, held: view(h, s) };
    },
    /** Forget a token's hold and its reads (the stuck-K rule stopped the token: what comes after is a new start). */
    drop: (token) => (seen.delete(token), held.delete(token)),
    holding: () => Object.fromEntries([...held].map(([t, h]) => [t, view(h, seen.get(t))])),
  };
}

/**
 * Fix review ZC-M-43: the loans to watch that were saved before a restart, read again. `got[i]` is the read of
 * `ids[i]`, or undefined when it failed. A loan that could not be read stays on the list for the next loop instead of
 * being dropped: returns { watch: [[id, loan]], unread: [id as string] }.
 */
export function restoreWatch(ids, got, isWatched) {
  const watch = [], unread = [];
  ids.forEach((id, i) => {
    if (got[i] === undefined) unread.push(String(id));
    else if (isWatched(got[i])) watch.push([id, got[i]]);
  });
  return { watch, unread };
}

/**
 * Fix review ZC-M-42: the block span of one eth_getLogs call. The RPC refuses a range that holds too many logs, so a
 * refused call halves the span, down to one block, and a good one doubles it again, up to `max`. `refused()` returns
 * false when the span was already one block: that block cannot be read, and the scan reports it.
 */
export function makeLogWindow(max = 5000) {
  let span = max;
  return {
    span: () => span,
    ok: () => void (span = Math.min(max, span * 2)),
    refused: () => (span > 1 ? ((span = Math.max(1, Math.floor(span / 2))), true) : false),
  };
}

/** Fix review ZC-M-09, M-37: a refusal that only says the keeper price was too old, or older than one already used. */
const AGED = ["StaleKeeperPrice()", "OldKeeperPrice()"].map((e) => ethers.id(e).slice(0, 10));
export const agedPrice = (e) => {
  const text = `${e?.data ?? ""} ${e?.info?.error?.data ?? ""} ${e?.shortMessage ?? ""} ${e?.message ?? ""}`;
  return AGED.some((sel) => text.includes(sel)) || /StaleKeeperPrice|OldKeeperPrice/.test(text);
};

/**
 * One signature per token per second. PriceModule orders keeper prices by their timestamp, a whole second: of two
 * prices signed for the same second it cannot tell which is the newer one, and its bound for a liquidation (fix
 * review ZC-M-30) needs a strictly newer price on chain. So a read stamped with a second that already has a
 * signature, or with an earlier one, is not signed, whatever its price. The next read is.
 */
export const secondTaken = (lastTs, ts) => lastTs !== undefined && ts <= lastTs;

/**
 * The keeper's signing rules for one read of one token, kept together so that they are tested as a whole: the
 * stuck-K rule, then the hold. It remembers the last signed price of each token for `refMaxAgeMs`.
 *
 * step(token, { price, at, feed, bandBps, stuckK, maxGapMs, prevAttemptAt, minSinceLastMs })
 *   -> { sign, under, held?, confirmed?, stopped?, stoppedNow?, resumedNow?, since?, gapBps? }
 *   stuckK: whether the stuck-K rule applies to the token. When it stops the token, and when the token resumes, the
 *   last signed price and any hold are forgotten (fix review ZC-L-19): the first price after a frozen mark is not
 *   compared with the frozen one. It is then signed at once when a valid F is within its band, and held otherwise.
 */
export function makeSignRules({ confirmMs, stuckMs, refMaxAgeMs = 600_000 }) {
  const hold = makeHold(confirmMs);
  const stuck = makeStuckK(stuckMs);
  const lastSigned = {}; // token -> { price, under, at }: kept after the signature itself expires
  return {
    hold,
    stuck,
    lastSigned,
    step(token, { price, at, feed, bandBps, stuckK, maxGapMs, prevAttemptAt, minSinceLastMs }) {
      let resumedNow = false;
      if (stuckK) {
        const k = stuck.track(token, { price, at, feed });
        resumedNow = k.resumedNow;
        if (k.resumedNow || k.stoppedNow) {
          delete lastSigned[token];
          hold.drop(token);
        }
        if (k.stopped) return { sign: false, stopped: true, stoppedNow: k.stoppedNow, since: k.since, gapBps: k.gapBps ?? 0n };
      }
      const last = lastSigned[token] && at - lastSigned[token].at < refMaxAgeMs ? lastSigned[token] : null;
      const d = hold.decide(token, { price, at, last, feed, bandBps, maxGapMs, prevAttemptAt, minSinceLastMs });
      if (d.sign) lastSigned[token] = { price: price.toString(), under: d.under, at };
      return { ...d, resumedNow };
    },
  };
}

async function main() {
  const rpcTimeout = Number(env("RPC_TIMEOUT_MS", "10000"));
  const fr = new ethers.FetchRequest(env("RPC_URL"));
  fr.timeout = rpcTimeout; // ethers' default is 300 s: one hung request froze the whole keeper
  // no request cache: back-to-back sends must each see the latest nonce
  const provider = new ethers.JsonRpcProvider(fr, undefined, { cacheTimeout: -1 });
  const wallet = new ethers.Wallet(env("KEEPER_PK"), provider);
  const credit = new ethers.Contract(env("CREDIT_ADDRESS"), CREDIT_ABI, wallet);
  const pmAddr = await credit.prices();
  const pm = new ethers.Contract(pmAddr, PM_ABI, provider);
  // The keeper reads the v7 PriceModule only (feeds and switches, no pools): refuse anything else at start.
  await readRetrying(() => pm.feedPrice.staticCall(ethers.ZeroAddress).catch((e) => {
    if (e?.code === "CALL_EXCEPTION" && e?.data === "0x") throw new Error("this PriceModule has no feedPrice(): it predates the audit 3 fixes");
    return 0n; // TokenNotEnabled(0x0) is the expected answer
  }), "PriceModule.feedPrice");
  const { chainId } = await provider.getNetwork();
  const tokens = JSON.parse(env("TOKENS"));
  for (const t of tokens) if (t.market === "dex") throw new Error(`TOKENS: ${t.hl || t.address} has market "dex", which the v7 contracts no longer price (no pools)`);
  const byAddr = Object.fromEntries(tokens.map((t) => [ethers.getAddress(t.address), t]));
  const pollMs = Number(env("POLL_MS", "4000"));
  const priceMs = Number(env("PRICE_MS", "5000"));
  const scanMs = Number(env("SCAN_MS", "30000"));
  const txWaitMs = Number(env("TX_WAIT_MS", "45000"));
  const minGas = ethers.parseEther(env("MIN_GAS", "0.5"));
  const webhook = process.env.ALERT_WEBHOOK;

  if ((await pm.keeperSigner()).toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`KEEPER_PK ${wallet.address} is not PriceModule.keeperSigner`);
  }

  /** Alerts are sent without being waited on, with a timeout: a webhook that hangs can't hold anything up. */
  const alert = (text) => {
    console.log(text);
    if (!webhook) return;
    fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(5000) }).catch((e) => console.error("alert failed", e.message));
  };
  /** The same alert at most once per `everyMs`. */
  const said = new Map();
  const alertEvery = (key, everyMs, text) => {
    if (Date.now() - (said.get(key) ?? 0) < everyMs) return;
    said.set(key, Date.now());
    alert(text);
  };

  const meta = {}; // token -> { decimals, bandBps, pegged, routeB }
  const readMeta = async (a) => {
    const c = await readRetrying(() => pm.config(a), `PriceModule.config(${a})`);
    // Fails closed (audit L-27): a pegged() read that keeps failing stops the keeper (the wrapper starts it again)
    // instead of treating the token as unpegged for the life of the process. The chain decides: a "usd" token that
    // the PriceModule does not peg (the testnet rehearsals configure tUSDC as a keeper token) is still signed at $1.
    const pegged = await readRetrying(() => pm.pegged(a), `PriceModule.pegged(${a})`);
    const routeB = pegged ? false : await readRetrying(() => pm.routeB(a), `PriceModule.routeB(${a})`);
    meta[a] = { pegged, routeB, decimals: Number(c.decimals), bandBps: BigInt(c.maxDeviationBps || 0) };
  };
  for (const a of Object.keys(byAddr)) await readMeta(a);
  console.log(`pegged (never signed, priced at $1): ${Object.keys(meta).filter((a) => meta[a].pegged).map((a) => byAddr[a]?.hl || a).join(", ") || "none"}`);

  // ---------------------------------------------------------------- signing (its own loops, no RPC)
  // Pegged tokens (USDC) are never signed (see txPrice). The keeper's own sums price them at exactly $1.
  const ONE_USD = (10n ** 18n).toString();
  let signed = {}; // token -> { price, timestamp, signature, usd }: only tokens the keeper signs, never a pegged one
  let lastPriceAt = 0;
  const fetchTimeout = Number(process.env.FETCH_TIMEOUT_MS || 4000);
  // C-03: a price past the token's band is held HOLD_CONFIRM_MS (default 15 s) before it is signed
  const holdConfirmMs = Number(env("HOLD_CONFIRM_MS", "15000"));
  // the stuck-K rule and the hold, with the last signed price of each token (audit 3 change 3; C-03)
  const rules = makeSignRules({ confirmMs: holdConfirmMs, stuckMs: Number(env("STUCK_K_MS", "150000")) });
  const { hold, stuck, lastSigned } = rules;
  const stuckApplies = (a) => !!meta[a]?.routeB || byAddr[a]?.market === "perp";
  // the oldest keeper price a liquidation accepts (PriceModule.keeperMaxAge), read again with the token settings
  let liqMaxAgeS = SIG_LIFE_S;
  let prevAttemptAt = 0, lastAttemptAt = 0; // the Hyperliquid read attempts, failed ones included (ZC-L-15)
  liqMaxAgeS = Number(await readRetrying(() => pm.keeperMaxAge(), "PriceModule.keeperMaxAge"));
  const startedAt = Date.now();
  const beatSig = {}; // addr -> the newest signature, kept after it is no longer served: a heartbeat can still carry it
  const sigSecond = {}; // addr -> the second of the newest signature ever made: one signature per token per second
  const feeds = {}; // addr -> { price: bigint, at }: F (PriceModule.feedPrice), read by the work loop; 0n while invalid

  /** The price the keeper's own sums use: the signature, or $1 for a pegged token. */
  const priceOf = (a) => (meta[a]?.pegged ? { price: ONE_USD, timestamp: Math.floor(Date.now() / 1000), signature: "0x", usd: "1" } : signed[a]);

  /** Signs one price, stamped with the time it was observed. Never replaces a newer signature with an older one. */
  const signOne = async (addr, px, at) => {
    const t = byAddr[addr];
    const price = parseMark(px);
    if (!price) return void console.error(`no usable price for ${t.hl} (${t.market}): ${JSON.stringify(px)}`);
    const ts = Math.floor(at / 1000);
    if (secondTaken(sigSecond[addr], ts)) return;
    // F, when the work loop read it in the last minute: what the hold and the stuck-K rule compare K with
    const f = feeds[addr] && Date.now() - feeds[addr].at < 60_000 ? feeds[addr].price : null;
    // The stuck-K rule (audit 3 change 3, fix review ZC-M-44) and the hold (C-03, fix review ZC-M-39, M-40, M-41).
    // The stuck-K rule runs for a perp mark, which moves all the time, and for any token with route B on.
    const d = rules.step(addr, {
      price, at, feed: f, bandBps: meta[addr].bandBps, stuckK: stuckApplies(addr),
      maxGapMs: 2 * priceMs + 2 * fetchTimeout, prevAttemptAt, minSinceLastMs: (liqMaxAgeS + 2 + Math.max(0, skewS)) * 1000,
    });
    if (d.resumedNow) alert(`Equator keeper: ${t.hl} moved again ($${px}): signing it again, heartbeats included`);
    if (d.stopped) {
      if (signed[addr]) signed = Object.fromEntries(Object.entries(signed).filter(([a]) => a !== addr));
      delete beatSig[addr];
      if (d.stoppedNow) alert(`Equator keeper: ${t.hl}'s price has not changed for ${Math.round((at - d.since) / 1000)} s ($${px})${d.gapBps > 0n ? ` while RedStone shows it ${Number(d.gapBps) / 100}% lower` : ""}. Stopped signing it, heartbeats included. ${meta[addr].routeB ? "Route B takes over at F once armed (3 min after the last signature), if F is valid" : "Liquidations of it wait"}. Check the price source.`);
      return;
    }
    if (!d.sign) {
      // ZC-M-14: the last signature is from before the move that is being checked. It is not served during the hold,
      // so nobody opens a loan on the price from before a fall.
      if (signed[addr]) signed = Object.fromEntries(Object.entries(signed).filter(([a]) => a !== addr));
      alertEvery(`hold:${addr}`, 600_000, `Equator keeper: holding ${t.hl} at $${px} (${d.held.why}); it is signed only once the reads of ${Math.round(holdConfirmMs / 1000)} s agree. Check the market.`);
      // fix review ZC-M-41: a hold that stays open is a market that will not settle, or a mark somebody keeps moving
      if (at - d.held.since > 4 * holdConfirmMs) alertEvery(`holdlong:${addr}`, 300_000, `Equator keeper: ${t.hl} has been held for ${Math.round((at - d.held.since) / 1000)} s without the reads agreeing: it has no keeper price. Check the Hyperliquid mark.`);
      return;
    }
    if (d.confirmed) alert(d.confirmed.back
      ? `Equator keeper: ${t.hl} is back at $${px}, inside its band of the last signed price: signed. The price that began the hold at ${new Date(d.confirmed.since).toISOString()} (it had ${d.confirmed.why}) was never signed.`
      : `Equator keeper: ${t.hl} at $${px} held since ${new Date(d.confirmed.since).toISOString()} (${d.confirmed.why}) and confirmed: signed`);
    const sp = { price: price.toString(), timestamp: ts, signature: await wallet.signMessage(digest(chainId, pmAddr, addr, price, ts)), usd: String(px) };
    if (secondTaken(sigSecond[addr], ts)) return; // another one for this second, or a newer one, landed while this one was being signed
    sigSecond[addr] = ts;
    signed = { ...signed, [addr]: sp };
    beatSig[addr] = sp;
    if (Math.floor(Date.now() / 1000) - ts < SERVE_S) lastPriceAt = Date.now();
  };
  /** Stops serving what is no longer good to serve. */
  const prune = () => {
    const nowS = Math.floor(Date.now() / 1000);
    signed = Object.fromEntries(Object.entries(signed).filter(([, s]) => nowS - s.timestamp < SERVE_S));
  };

  const hlNeeded = tokens.some((t) => t.market === "perp" || t.market === "spot" || !t.market);
  const hlSpot = tokens.some((t) => t.market === "spot");
  let hlWait = priceMs, hlNextAt = 0;
  const refreshPrices = async () => {
    if (hlNeeded && Date.now() >= hlNextAt) {
      const observed = Date.now();
      // every attempt counts for the hold's read gap, failed ones included (fix review ZC-L-15)
      prevAttemptAt = lastAttemptAt;
      lastAttemptAt = observed;
      let marks = null;
      try {
        marks = await fetchMarks({ spot: hlSpot });
        hlWait = priceMs;
        // one of the two requests failed: the other market's marks are still signed (fix review ZC-L-21)
        if (marks.failed) console.error(`hyperliquid ${marks.failed.market}: ${marks.failed.error?.message}; the other marks are used`);
      } catch (e) {
        // back off on 429/5xx so the keeper does not hammer an endpoint that is refusing it
        hlWait = Math.min(hlWait * 2, 15000);
        hlNextAt = Date.now() + hlWait;
        console.error(`hyperliquid: ${e.message}, next try in ${Math.round(hlWait / 1000)}s`);
      }
      // each token on its own: a missing, zero or broken price pauses only that token
      if (marks)
        for (const [addr, t] of Object.entries(byAddr)) {
          if (meta[addr].pegged || t.market === "usd") continue;
          const px = t.market === "spot" ? marks.spot[t.hl] : marks.perp[t.hl];
          if (px !== undefined) await signOne(addr, px, observed); // stamped with the time the price was observed
        }
    }
    // a "usd" token the PriceModule does not peg: $1, stamped now
    for (const [addr, t] of Object.entries(byAddr)) if (t.market === "usd" && !meta[addr].pegged) await signOne(addr, "1", Date.now());
    prune();
  };
  const signLoop = async () => {
    for (;;) {
      const t0 = Date.now();
      try {
        await refreshPrices();
      } catch (e) {
        console.error("signing error", e.message);
      }
      await sleep(Math.max(250, priceMs - (Date.now() - t0)));
    }
  };

  // ---------------------------------------------------------------- reading the chain
  // Batch reads into Multicall3 eth_calls (Elysium has it), in chunks, each read allowed to fail on its own.
  const MC_ADDR = process.env.MULTICALL || "0xcA11bde05977b3631167028862bE2a173976CA11";
  const mc = (await provider.getCode(MC_ADDR)) !== "0x"
    ? new ethers.Contract(MC_ADDR, ["function aggregate3((address target,bool allowFailure,bytes callData)[]) view returns ((bool success,bytes returnData)[])"], provider)
    : null;
  const CHUNK = Number(process.env.MULTICALL_CHUNK || 150);
  /** reads: [[contract, fn, args]] -> results, each the decoded value or `undefined` where that read failed. */
  const readMany = async (reads) => {
    if (!reads.length) return [];
    const one = (r) => (r.length === 1 ? r[0] : r);
    const out = [];
    for (let i = 0; i < reads.length; i += CHUNK) {
      const part = reads.slice(i, i + CHUNK);
      if (!mc) {
        out.push(...(await Promise.all(part.map(([c, fn, args]) => c[fn](...args).catch(() => undefined)))));
        continue;
      }
      const res = await mc.aggregate3.staticCall(part.map(([c, fn, args]) => ({ target: c.target, allowFailure: true, callData: c.interface.encodeFunctionData(fn, args) })));
      res.forEach((o, k) => {
        try {
          out.push(o.success ? one(part[k][0].interface.decodeFunctionResult(part[k][1], o.returnData)) : undefined);
        } catch {
          out.push(undefined);
        }
      });
    }
    return out;
  };

  // ---------------------------------------------------------------- scan cursors, kept across restarts
  const pool = process.env.POOL_ADDRESS ? new ethers.Contract(process.env.POOL_ADDRESS, POOL_ABI, wallet) : null;
  const poolStart = Number(process.env.POOL_FROM_BLOCK || 0);
  const stateFile = process.env.STATE_FILE || ".keeper-state.json";
  const stateKey = `${chainId}:${credit.target}:${pool?.target ?? ""}`.toLowerCase();
  const loans = new Map(); // id -> loan (active threshold loans only)
  const positions = new Map(); // "coll:borrower" -> latest health snapshot (served at /loans)
  let scanned = 0n;
  let poolFrom = poolStart;
  let saved;
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (st.key === stateKey) saved = st;
  } catch {}
  if (saved) {
    scanned = BigInt(saved.scanned || 0);
    poolFrom = Math.max(poolStart, Number(saved.poolFrom || poolStart));
    for (const key of saved.positions || []) {
      const [coll, borrower] = key.split(":");
      positions.set(key, { coll, borrower });
    }
    console.log(`resuming scans: loans after ${scanned}, pool from block ${poolFrom}, ${(saved.watch || []).length} loans and ${positions.size} positions to watch`);
  }
  const save = () => {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ key: stateKey, scanned: scanned.toString(), watch: [...new Set([...loans.keys()].map(String).concat(saved?.watch ?? []))], poolFrom, positions: [...positions].filter(([, P]) => !P.closed).map(([k]) => k) }));
    } catch (e) {
      console.error(`could not save ${stateFile}: ${e.message}`);
    }
  };

  // Audit L-02: the scans never hold up the checks. Each loop reads at most SCAN_BUDGET_MS of history and then checks
  // what is known; a fresh container catches up over a few loops instead of being idle until the whole history is read.
  const scanBudgetMs = Number(env("SCAN_BUDGET_MS", "2000"));
  let caughtUp = false, catchingUpSince = Date.now(), poolHead = null;
  const scanFailing = {}; // "loan" | "pool" -> { since, error }: a scan that keeps failing, reported on /health (ZC-M-42)

  /** New loans since the last scan, read in multicall chunks; the cursor moves only past loans actually read.
   *  Returns true once every loan has been read. */
  const scanLoans = async (deadline) => {
    const n = await credit.loanCount();
    if (saved?.watch?.length) {
      // fix review ZC-M-43: the list is cleared only of the loans that were read; the rest are read again next loop
      const ids = saved.watch.map((x) => BigInt(x));
      const got = await readMany(ids.map((id) => [credit, "getLoan", [id]]));
      const r = restoreWatch(ids, got, (L) => L.status === ACTIVE && L.t.thresholdBps > 0n);
      for (const [id, L] of r.watch) loans.set(id, L);
      saved.watch = r.unread;
      if (r.unread.length) console.error(`could not read ${r.unread.length} of the loans watched before the restart: trying again`);
    }
    while (scanned < n) {
      const ids = [];
      for (let id = scanned + 1n; id <= n && ids.length < 300; id++) ids.push(id);
      const got = await readMany(ids.map((id) => [credit, "getLoan", [id]]));
      let upTo = scanned;
      for (let i = 0; i < ids.length; i++) {
        if (got[i] === undefined) break; // read it again next time rather than skip it
        if (got[i].status === ACTIVE && got[i].t.thresholdBps > 0n) loans.set(ids[i], got[i]);
        upTo = ids[i];
      }
      if (upTo === scanned) throw new Error(`could not read loan ${scanned + 1n}`);
      scanned = upTo;
      save();
      if (scanned < n && Date.now() > deadline) return false; // checked after a batch: every call moves the cursor
    }
    return true;
  };

  /** Pool positions from Borrowed events. The cursor moves per chunk, so a failed call resumes where it stopped, and
   *  the last few blocks are always read again, in case the RPC's log index was a block behind its head.
   *  Returns true once it has read up to the head. */
  const REORG = 20;
  const logWindow = makeLogWindow(5000);
  const scanPool = async (deadline) => {
    const head = await provider.getBlockNumber();
    poolHead = head;
    let from = Math.max(poolStart, poolFrom - REORG);
    while (from <= head) {
      const to = Math.min(head, from + logWindow.span() - 1);
      let evs;
      try {
        evs = await pool.queryFilter(pool.filters.Borrowed(), from, to);
        logWindow.ok();
      } catch (e) {
        // fix review ZC-M-42: a range with too many logs is refused: read half of it, down to one block
        if (logWindow.refused()) continue;
        throw new Error(`pool events of block ${from} could not be read (${e.shortMessage ?? e.message})`);
      }
      for (const ev of evs) {
        const key = `${ethers.getAddress(ev.args.coll)}:${ethers.getAddress(ev.args.borrower)}`;
        if (!positions.has(key) || positions.get(key).closed) positions.set(key, { coll: ethers.getAddress(ev.args.coll), borrower: ethers.getAddress(ev.args.borrower) });
      }
      poolFrom = to + 1;
      from = to + 1;
      save();
      if (from <= head && Date.now() > deadline) return false; // checked after a chunk: every call moves the cursor
    }
    return true;
  };

  // ---------------------------------------------------------------- sending
  const kp = (sp, token) => txPrice(sp, !!meta[ethers.getAddress(token)]?.pegged);
  let skewS = 0;
  let lastNudge = 0;

  // Gas. The node estimates against its latest block, and the transaction is mined later, where the same call can
  // cost more: the pool books a market's interest once per block time (a backstop estimated right after the keeper's
  // own flag skips it, the mined one pays up to ~60k for it), the first unit of fees writes a fresh slot (20k), and
  // the price check does a little more once the block is newer than the signature. ethers sends with exactly the
  // estimate, so flags and backstops ran out of gas, at the worst moment and sometimes several times in a row.
  // Every send carries half as much again plus a flat allowance; gas that is not used is not paid for.
  const GAS_PAD = 150_000n;
  const withGas = async (tx, from = wallet) => (tx.gasLimit != null ? tx : { ...tx, gasLimit: ((await from.estimateGas(tx)) * 3n) / 2n + GAS_PAD });

  // One transaction at a time per key, first come first served (ZC-H-02): the work loop and the heartbeat loop send
  // on their own, and two sends from one key at once would take the same nonce. A heartbeat waits behind one
  // liquidation at most, never behind a whole round of them.
  const queues = new Map();
  const inTurn = (from, fn) => {
    const run = (queues.get(from.address) ?? Promise.resolve()).then(fn);
    queues.set(from.address, run.catch(() => {}));
    return run;
  };

  /**
   * Send and wait, with a timeout. A transaction that is not mined in TX_WAIT_MS is looked up: if the node dropped it,
   * its nonce is free again; if it is still pending, a 0-value self-transfer at the same nonce and twice the fee
   * replaces it, so the keeper's nonce never stays stuck.
   */
  const sendTx = (tx, label, waitMs = txWaitMs, from = wallet) => inTurn(from, () => sendNow(tx, label, waitMs, from));
  // fix review ZC-M-30: the host clock against the chain's, from each mined transaction (a heartbeat every minute)
  /** Records the measured clock difference, and says so once when the host is found 3 s or more ahead. */
  const setSkew = (v) => {
    const was = skewS;
    skewS = v;
    if (skewS >= 3 && was < 3) alert(`Equator keeper: the host clock is ${skewS} s ahead of the chain's. Signatures live that much longer on chain; the keeper waits that much longer before it signs a move. Fix the host clock (NTP).`);
  };
  const noteSkew = (rc, sentAtMs, minedAtMs) => {
    provider.getBlock(rc.blockNumber).then((b) => {
      if (b) setSkew(clockSkewS({ sentAtMs, minedAtMs, blockTs: b.timestamp }));
    }).catch(() => {});
  };
  const sendNow = async (tx, label, waitMs, from) => {
    const sent = await within(withGas(tx, from).then((t) => from.sendTransaction(t)), rpcTimeout * 2, `${label}: send`);
    try {
      return await sent.wait(1, waitMs);
    } catch (e) {
      if (e.code !== "TIMEOUT") throw e;
      const seen = await provider.getTransaction(sent.hash).catch(() => null);
      if (!seen) {
        alert(`Equator keeper: ${label} tx ${sent.hash} was dropped before it was mined; it will be retried`);
        return null;
      }
      if (seen.blockNumber) return null; // mined right at the timeout: the next loop sees its effect
      const bump = (v) => (v ? v * 2n : undefined);
      const fee = seen.maxFeePerGas ? { maxFeePerGas: bump(seen.maxFeePerGas), maxPriorityFeePerGas: bump(seen.maxPriorityFeePerGas || 1n) } : { gasPrice: bump(seen.gasPrice) };
      alert(`Equator keeper: ${label} tx ${sent.hash} stuck for ${waitMs / 1000}s at nonce ${sent.nonce}; replacing it`);
      try {
        const rep = await within(from.sendTransaction({ to: from.address, value: 0, nonce: sent.nonce, ...fee }), rpcTimeout * 2, "replacement send");
        await rep.wait(1, waitMs).catch(() => {});
      } catch (err) {
        alert(`Equator keeper: could not replace the stuck tx ${sent.hash}: ${err.shortMessage ?? err.message}`);
      }
      return null;
    }
  };

  // Orbit chains only make blocks when there are transactions. eth_call runs against the latest block's
  // timestamp, so on a quiet chain a fresh signed price looks like it's from the future and the simulation
  // refuses it. Before simulating, nudge a new block with a 0-value self-transfer if the head is stale
  // (at most once every 10 s). It also measures the host clock against the chain's.
  const freshHead = async (from = wallet) => {
    const head = await provider.getBlock("latest");
    const lag = Math.floor(Date.now() / 1000) - Number(head.timestamp);
    if (lag < -5) skewS = lag; // a block from our future: the host clock is behind
    if (lag <= 8 || Date.now() - lastNudge < 10_000) return false;
    lastNudge = Date.now();
    const rc = await sendTx({ to: from.address, value: 0 }, "head nudge", txWaitMs, from); // from the wallet that sends next (ZC-I-02)
    if (rc) {
      const b = await provider.getBlock(rc.blockNumber);
      setSkew(Math.floor(Date.now() / 1000) - Number(b.timestamp) - 1); // just mined: anything well over zero is our clock
    }
    return !!rc;
  };

  /** Simulate, then send. `want` checks the simulated return value: a call that would do nothing is not sent. */
  const simulateAndSend = async (to, data, label, want, { quiet = false, waitMs, from = wallet } = {}) => {
    const tx = { to, data };
    await freshHead(from);
    let ret;
    try {
      ret = await provider.call({ ...tx, from: from.address }); // skips healthy, closed or disputed prices
    } catch (e) {
      console.log(`${label}: simulation refused (${e.shortMessage ?? e.message})`);
      return { refused: true, aged: agedPrice(e) };
    }
    if (want && !want(ret)) return { refused: true };
    const sentAtMs = Date.now();
    const rc = await sendTx(tx, label, waitMs, from);
    if (rc) (quiet ? console.log : alert)(`Equator: ${label}, tx ${rc.hash}`);
    if (rc) noteSkew(rc, sentAtMs, Date.now()); // a send that waited its turn was "sent" later: that only hides a clock ahead, never invents one
    return { rc };
  };

  // ---------------------------------------------------------------- threshold loans (Credit)
  const loanBackoff = makeBackoff();
  // good for a liquidation: 3 s short of the oldest keeper price the contracts accept for one (PriceModule.keeperMaxAge)
  const sigOk = (s) => s && Math.floor(Date.now() / 1000) - s.timestamp < Math.min(SIG_LIFE_S, liqMaxAgeS) - 3;
  const checkLoans = async () => {
    const ids = [...loans.keys()];
    const rows = await readMany(ids.flatMap((id) => [[credit, "getLoan", [id]], [credit, "interestDue", [id]]]));
    // candidates: the keeper's own K puts them at most half a band under the threshold. The contract triggers at
    // max(K, F), which only lowers the LTV, so a loan under that line at K is not liquidatable on chain either
    const cands = [];
    ids.forEach((id, i) => {
      const L = rows[2 * i], interest = rows[2 * i + 1];
      if (L === undefined || interest === undefined) return;
      if (L.status !== ACTIVE) return void (loans.delete(id), loanBackoff.clear(id));
      loans.set(id, L);
      const coll = ethers.getAddress(L.t.collToken), loan = ethers.getAddress(L.t.loanToken);
      const sc = priceOf(coll), sl = priceOf(loan);
      if (!sigOk(sc) || !sigOk(sl) || !meta[coll] || !meta[loan]) return; // token not served (now) by this keeper
      const ltv = ltvBps({ debt: L.t.principal + interest, loanDec: meta[loan].decimals, pLoan: BigInt(sl.price), coll: L.t.collateral, collDec: meta[coll].decimals, pColl: BigInt(sc.price) });
      const near = L.t.thresholdBps - (L.t.thresholdBps * meta[coll].bandBps) / 20000n;
      if (ltv < near || loanBackoff.skip(id, ltv)) return;
      cands.push({ id, L, sc, sl, ltv });
    });
    if (!cands.length) return;
    // the contract's own LTV where it can be read (it may not be on a quiet chain: then the simulation decides)
    const readTheirs = () => readMany(cands.map((c) => [credit, "ltvBps", [c.id, kp(c.sc, c.L.t.collToken), kp(c.sl, c.L.t.loanToken)]]));
    let theirs = await readTheirs();
    // fix review ZC-I-19: on a quiet chain the read runs at an old block's time and refuses a fresh price. Make a
    // block and read once more, so a candidate is not dropped for that
    if (theirs.some((x) => x === undefined) && (await freshHead().catch(() => false))) theirs = await readTheirs();
    for (const [i, c] of cands.entries()) {
      // That read is exactly what a liquidation would see. When it fails the sources disagree (see checkGaps) and
      // the contract refuses too: don't try and don't back off, so the keeper acts on the first loop after the
      // prices agree again.
      if (theirs[i] === undefined) {
        loanBackoff.clear(c.id);
        continue;
      }
      const ltv = theirs[i] ?? c.ltv;
      if (ltv < c.L.t.thresholdBps) continue;
      try {
        // Fix review ZC-M-09, M-37: each liquidation carries the newest signature, read just before it is sent, not
        // the one the pass started with. A refusal that only says the price was too old (StaleKeeperPrice), or older
        // than one already used (OldKeeperPrice), is tried again at once when a newer signature is there, and never
        // backs the loan off: the next loop comes with a new price.
        const coll = ethers.getAddress(c.L.t.collToken), loan = ethers.getAddress(c.L.t.loanToken);
        let r, tried = 0n;
        for (let n = 0; n < 3; n++) {
          const sc = priceOf(coll), sl = priceOf(loan);
          if (!sigOk(sc) || !sigOk(sl) || BigInt(sc.timestamp) <= tried) break;
          tried = BigInt(sc.timestamp);
          const data = credit.interface.encodeFunctionData("liquidate", [c.id, kp(sc, coll), kp(sl, loan)]);
          r = await simulateAndSend(credit.target, data, `liquidated loan ${c.id} at ${Number(ltv) / 100}% LTV (threshold ${Number(c.L.t.thresholdBps) / 100}%)`);
          if (!r.refused || !r.aged) break;
        }
        if (!r || (r.refused && r.aged)) loanBackoff.clear(c.id);
        else if (r.refused) loanBackoff.refused(c.id, ltv);
        else if (r.rc) loans.delete(c.id), loanBackoff.clear(c.id);
      } catch (e) {
        // one loan's failure never skips the others
        console.error(`loan ${c.id}: ${e.shortMessage ?? e.message}`);
      }
    }
  };

  // ---------------------------------------------------------------- pooled markets
  let poolAsset, usdcC;
  const backstopMax = process.env.BACKSTOP_MAX ? Number(process.env.BACKSTOP_MAX) : undefined;
  const ensureAllowance = async () => {
    if ((await usdcC.allowance(wallet.address, pool.target)) >= 10n ** 30n) return;
    await sendTx(await usdcC.approve.populateTransaction(pool.target, ethers.MaxUint256), "approve backstop");
    console.log("approved the pool to pull the keeper's USDC for backstops");
  };
  let backstopOn = false;
  // Audit L-03: the backstop pays with the keeper's own USDC. Under this floor /health reports it (a backstop that
  // cannot run is not a healthy keeper). Default: BACKSTOP_MAX when set, else 1 USDC.
  const backstopFloor = Number(process.env.BACKSTOP_MIN_USDC ?? backstopMax ?? 1);
  let usdcBal = null, usdcAllowance = null, usdcAt = 0;
  if (pool) {
    poolAsset = ethers.getAddress(await pool.asset());
    backstopOn = (await pool.keeper()).toLowerCase() === wallet.address.toLowerCase();
    if (!backstopOn) console.log("note: this key is not the pool's keeper; backstop disabled");
    usdcC = new ethers.Contract(poolAsset, ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], wallet);
    if (!meta[poolAsset]) await readMeta(poolAsset);
    // Audit N-02 (the L-29 half): every position is priced against the pool asset. A pegged one needs no signature;
    // any other must be in TOKENS, or the keeper would judge no position at all while reporting itself healthy.
    if (!meta[poolAsset].pegged && !byAddr[poolAsset]) throw new Error(`TOKENS has no entry for the pool asset ${poolAsset}, which is not pegged: no position could be judged`);
  }
  /** The backstop budget, read every 30 s. The allowance is given as soon as there is USDC to spend. */
  const checkBackstopFunds = async () => {
    if (!pool || Date.now() - usdcAt < 30_000) return;
    usdcAt = Date.now();
    // fix review ZC-L-23: the role is read again, so a key rotation that leaves it on another address is reported
    const on = (await pool.keeper()).toLowerCase() === wallet.address.toLowerCase();
    if (on !== backstopOn) alert(`Equator keeper: ${wallet.address} is ${on ? "now" : "no longer"} the Pool's keeper: the backstop ${on ? "runs again" : "cannot run"}.`);
    backstopOn = on;
    if (!backstopOn) return;
    [usdcBal, usdcAllowance] = await Promise.all([usdcC.balanceOf(wallet.address), usdcC.allowance(wallet.address, pool.target)]);
    const floor = ethers.parseUnits(String(backstopFloor), meta[poolAsset].decimals);
    if (usdcBal < floor) alertEvery("usdc-low", 3_600_000, `Equator keeper: ${wallet.address} holds ${ethers.formatUnits(usdcBal, meta[poolAsset].decimals)} USDC for backstops, under the floor of ${backstopFloor}. The pool backstop cannot run until it is topped up.`);
    else if (usdcAllowance < usdcBal) await ensureAllowance().then(() => (usdcAt = 0));
  };
  const backstopProblem = () => {
    if (!pool || !backstopOn || usdcBal === null) return null;
    const d = meta[poolAsset].decimals;
    if (usdcBal < ethers.parseUnits(String(backstopFloor), d)) return `backstop unfunded: the keeper holds ${ethers.formatUnits(usdcBal, d)} USDC, under the floor of ${backstopFloor}`;
    if (usdcAllowance < usdcBal) return "backstop: the pool may not pull the keeper's USDC yet (allowance)";
    return null;
  };
  const poolBackoff = makeBackoff();

  const checkPool = async (again = false) => {
    const open = [...positions].filter(([, P]) => !P.closed && sigOk(priceOf(P.coll)) && sigOk(priceOf(poolAsset)) && meta[P.coll]);
    if (!open.length) return;
    const colls = [...new Set(open.map(([, P]) => P.coll))];
    const sl = priceOf(poolAsset);
    const r = await readMany([
      ...colls.map((c) => [pool, "markets", [c]]),
      // the prices the pool liquidates at: collateral valued low, USDC high. The read fails while the sources
      // disagree (see checkGaps); the keeper's own price then only feeds /loans, and the pool refuses to act
      ...colls.map((c) => [pm, "getRiskPrices", [c, poolAsset, kp(priceOf(c), c), kp(sl, poolAsset), true]]),
      ...colls.map((c) => [pool, "liquidationsPaused", [c]]),
      ...open.flatMap(([, P]) => [[pool, "positions", [P.coll, P.borrower]], [pool, "debtOf", [P.coll, P.borrower]]]),
    ]);
    const mkts = Object.fromEntries(colls.map((c, i) => [c, r[i]]));
    const px = Object.fromEntries(colls.map((c, i) => [c, r[colls.length + i]]));
    // fix review ZC-I-19: a price read refused on a quiet chain (the head is older than the price) is read again
    // after a block of our own, once
    if (!again && colls.some((c) => px[c] === undefined) && (await freshHead().catch(() => false))) return checkPool(true);
    const paused = Object.fromEntries(colls.map((c, i) => [c, r[2 * colls.length + i] === true]));
    const base = 3 * colls.length;
    let bal;
    for (const [i, [key, P]] of open.entries()) {
      try {
        const m = mkts[P.coll], pos = r[base + 2 * i], debt = r[base + 2 * i + 1];
        if (!m || pos === undefined || debt === undefined) continue;
        const sc = priceOf(P.coll);
        if (debt === 0n) {
          positions.set(key, { ...P, debt: "0", ltvBps: 0, closed: true, computedAt: Date.now() });
          poolBackoff.clear(key);
          continue;
        }
        const contractPx = px[P.coll];
        const pColl = contractPx ? BigInt(contractPx[0]) : BigInt(sc.price), pLoan = contractPx ? BigInt(contractPx[1]) : BigInt(sl.price);
        const ltv = ltvBps({ debt, loanDec: meta[poolAsset].decimals, pLoan, coll: pos.collateral, collDec: Number(m.decimals), pColl });
        // price at which this position reaches the liquidation LTV
        const liqPrice = pos.collateral === 0n ? null : ethers.formatUnits((debt * pLoan * 10n ** m.decimals * 10000n) / (10n ** BigInt(meta[poolAsset].decimals) * pos.collateral * m.liqLtvBps), 18);
        positions.set(key, {
          ...P,
          collateral: pos.collateral.toString(),
          debt: debt.toString(),
          ltvBps: Number(ltv),
          liqLtvBps: Number(m.liqLtvBps),
          liquidationPrice: liqPrice,
          liquidatable: ltv >= m.liqLtvBps && !paused[P.coll],
          liquidationsPaused: paused[P.coll],
          bonusBps: Number(m.bonusBps),
          priceSource: contractPx ? "contract" : "keeper",
          computedAt: Date.now(),
        });
        // as for fixed loans: no contract price means the pool refuses too
        if (!contractPx) {
          poolBackoff.clear(key);
          continue;
        }
        // audit 3 change 8: the keeper backstops only past the market's backstopLtv (there is no flag and no clock)
        if (!backstopOn || ltv < m.backstopLtvBps || paused[P.coll] || poolBackoff.skip(key, ltv)) continue;
        // the backstop is paid with the keeper's own USDC (the safety fund only covers bad debt), with a budget per position
        bal ??= await usdcC.balanceOf(wallet.address);
        if (bal === 0n) {
          alertEvery(`nousdc:${key}`, 600_000, `Equator pool: backstop needed for ${P.borrower} at ${Number(ltv) / 100}% LTV but the keeper ${wallet.address} holds no USDC`);
          continue;
        }
        const cap = backstopMax !== undefined ? ethers.parseUnits(String(backstopMax), meta[poolAsset].decimals) : bal;
        const maxRepay = [bal, cap, debt].reduce((a, b) => (b < a ? b : a));
        await ensureAllowance();
        // the newest signature, read just before the send; an aged price never backs the position off (ZC-M-09, M-37)
        let res, tried = 0n;
        for (let n = 0; n < 3; n++) {
          const now = priceOf(P.coll);
          if (!sigOk(now) || BigInt(now.timestamp) <= tried) break;
          tried = BigInt(now.timestamp);
          res = await simulateAndSend(pool.target, pool.interface.encodeFunctionData("backstopLiquidate", [P.coll, P.borrower, maxRepay, kp(now, P.coll), kp(sl, poolAsset)]), `backstop liquidation of ${P.borrower} at ${Number(ltv) / 100}% LTV`);
          if (!res.refused || !res.aged) break;
        }
        if (!res || (res.refused && res.aged)) poolBackoff.clear(key);
        else if (res.refused) poolBackoff.refused(key, ltv);
        bal = undefined; // read again for the next one
      } catch (e) {
        // one position's failure (no gas, a dropped send) never skips the others
        console.error(`position ${key}: ${e.shortMessage ?? e.message}`);
        if (/insufficient funds/i.test(e.message || "")) alertEvery("gas-send", 600_000, `Equator keeper: ${wallet.address} has no gas to send (${e.shortMessage ?? e.message})`);
      }
    }
  };

  // ---------------------------------------------------------------- price gaps
  /** How far each signed K is from F, the token's RedStone answer in USDC (audit 3 change 5). Past the token's band
   *  (maxDeviationBps) it is alerted every 10 minutes while it lasts. K above F: liquidations are triggered at K
   *  (max(K, F)) and opens wait for F. K under F: liquidations wait for F to fall, and opens are valued at K. Either
   *  the signed price is wrong (a bad answer from the price API, a wrong token in TOKENS, a stolen key) or F is stuck
   *  or lagging. A person has to look. It also reads F for the hold and the stuck-K rule. */
  const gaps = {}; // token name -> { signed, feed, gapPct, at }
  let gapsAt = 0;
  const usd = (x) => Number(ethers.formatUnits(x, 18)).toPrecision(5);
  /** Fix review ZC-M-34: the band, the route B switch and the peg of every token, and the liquidation age, are read
   *  again every minute, so the hold, the stuck-K rule and the arm follow a change the Safe makes without a restart. */
  let metaAt = Date.now(), metaStale = false;
  const refreshMeta = async () => {
    if (Date.now() - metaAt < 10_000) return; // with the F read, every 10 s (fix review ZC-M-34)
    const addrs = Object.keys(meta);
    const r = await readMany([...addrs.flatMap((a) => [[pm, "config", [a]], [pm, "pegged", [a]], [pm, "routeB", [a]]]), [pm, "keeperMaxAge", []]]);
    const age = r[3 * addrs.length];
    // a token the Safe disabled answers none of the three reads (they revert): it is reported, and keeps its settings
    metaStale = age === undefined || Date.now() - metaAt > 300_000;
    if (age === undefined) return;
    metaAt = Date.now();
    if (Number(age) !== liqMaxAgeS) alert(`Equator keeper: PriceModule.keeperMaxAge is ${age} s (was ${liqMaxAgeS} s)`), (liqMaxAgeS = Number(age));
    addrs.forEach((a, i) => {
      const [c, pegged, routeB] = [r[3 * i], r[3 * i + 1], r[3 * i + 2]];
      if (c === undefined || pegged === undefined || routeB === undefined) return void alertEvery(`meta:${a}`, 3_600_000, `Equator keeper: the settings of ${byAddr[a]?.hl || a} can't be read from PriceModule (is the token disabled?). It keeps its last settings; remove it from TOKENS if it is no longer priced.`);
      const next = { pegged, routeB: pegged ? false : routeB, decimals: Number(c.decimals), bandBps: BigInt(c.maxDeviationBps || 0) };
      const was = meta[a];
      if (was.pegged !== next.pegged || was.routeB !== next.routeB || was.bandBps !== next.bandBps) alert(`Equator keeper: ${byAddr[a]?.hl || a} settings changed on chain: band ${Number(was.bandBps) / 100}% to ${Number(next.bandBps) / 100}%, route B ${was.routeB} to ${next.routeB}, pegged ${was.pegged} to ${next.pegged}`);
      meta[a] = next;
    });
  };
  const checkGaps = async () => {
    await refreshMeta().catch((e) => console.error("token settings", e.shortMessage ?? e.message));
    if (Date.now() - gapsAt < 10_000) return;
    gapsAt = Date.now();
    const own = Object.keys(byAddr).filter((a) => !meta[a]?.pegged);
    const all = await readMany(own.map((a) => [pm, "feedPrice", [a]]));
    own.forEach((a, i) => all[i] !== undefined && (feeds[a] = { price: BigInt(all[i]), at: Date.now() }));
    for (const a of own) {
      const name = byAddr[a].hl || a;
      const f = feeds[a]?.price;
      if (f === 0n) alertEvery(`nofeed:${a}`, 600_000, `Equator keeper: ${name} has no valid F (RedStone answer missing, too old, or turned off). Opens of it are refused; WHYPE liquidates at K alone, KNTQ waits unless its "K alone" is on.`);
      const k = (signed[a] ?? beatSig[a])?.price;
      if (!k || !f) continue;
      const s = BigInt(k);
      const [lo, hi] = s < f ? [s, f] : [f, s];
      const gapBps = ((hi - lo) * 10000n) / lo;
      gaps[name] = { signed: usd(s), feed: usd(f), gapPct: Number(gapBps) / 100, at: Date.now() };
      if (meta[a].bandBps === 0n || gapBps <= meta[a].bandBps) continue;
      alertEvery(`gap:${a}:${s < f ? "under" : "over"}`, 600_000, `Equator keeper: ${name} is signed at $${usd(s)} and RedStone (F) says $${usd(f)}, ${Number(gapBps) / 100}% apart, past its ${Number(meta[a].bandBps) / 100}% band. ` +
        (s > f ? "Liquidations are triggered at the signed price: check that it is right." : "Liquidations wait until F falls: check whether F is stuck."));
    }
  };

  // ---------------------------------------------------------------- heartbeats
  // PriceModule opens route B for a token once it has had no word from the keeper for KEEPER_SILENCE (3 minutes),
  // somebody armed it (armFallback) and ARM_DELAY (2 minutes) passed. PriceModule.heartbeat(token, price) is that word:
  // it checks only the signer and the signature's age, and it clears the arm. Every HEARTBEAT_MS (1 min) per signed
  // token; a refused or failed one is tried again after HEARTBEAT_RETRY_MS (12 s).
  //
  // ZC-H-02: the heartbeats run in their own loop. No amount of liquidation work in the work loop delays them: they
  // share only the transaction queue of the key, and with HEARTBEAT_PK not even that. Every due token goes in the same
  // Multicall3 aggregate3 transaction with failures allowed (audit 3 change 12), and the result of each is read from
  // the receipt's KeeperHeartbeat events: one that failed is retried and alerted.
  //
  // ZC-M-14, M-19: one also goes out when the signed price has moved HEARTBEAT_MOVE_BPS (2%) since the last one that
  // landed, at most every MOVE_BEAT_GAP_MS per token: see movedSince.
  //
  // Audit 3 change 3: a token the stuck-K rule stopped gets no heartbeat (it would keep route B shut), and the keeper
  // arms its route itself 3 minutes after its last signature, then every minute while it stays stopped.
  const heartbeatMs = Number(env("HEARTBEAT_MS", "60000"));
  const beatMoveBps = Number(env("HEARTBEAT_MOVE_BPS", "200"));
  const beatPrice = {}; // token -> the price the last heartbeat that landed carried
  const moveTried = {}; // token -> when a heartbeat for a move was last tried
  const beats = makeHeartbeatClock(Date.now, heartbeatMs, Number(env("HEARTBEAT_RETRY_MS", "12000")));
  const beatWallet = process.env.HEARTBEAT_PK ? new ethers.Wallet(process.env.HEARTBEAT_PK, provider) : wallet;
  const beatOk = (s) => s && Math.floor(Date.now() / 1000) - s.timestamp < BEAT_LIFE_S;
  const armed = {}; // token -> PriceModule shows its route B armed
  const armTried = {}; // token -> when the keeper last called armFallback for it
  const beatFails = {}; // token -> heartbeats in a row that failed
  const mcSend = mc ? new ethers.Contract(mc.target, MULTICALL_ABI, beatWallet) : null;
  const sendHeartbeats = async () => {
    if (!heartbeatMs) return;
    const own = Object.keys(byAddr).filter((a) => !meta[a].pegged);
    const at = await readMany(own.map((a) => [pm, "fallbackArmedAt", [a]])).catch(() => []);
    own.forEach((a, i) => {
      const on = at[i] !== undefined && BigInt(at[i]) !== 0n;
      if (on && !armed[a]) alert(`Equator keeper: route B of ${byAddr[a].hl} was armed on chain${stuck.stopped(a) ? " (the keeper stopped its price)" : "; sending a heartbeat to close it"}`);
      armed[a] = on;
    });
    // the stuck-K rule: arm the route of a stopped token
    for (const a of own) {
      if (!stuck.stopped(a) || !meta[a].routeB) continue;
      if (!armDue({ lastSigAtMs: lastSigned[a]?.at, lastTryMs: armTried[a], now: Date.now() })) continue;
      armTried[a] = Date.now();
      const r = await simulateAndSend(pmAddr, pm.interface.encodeFunctionData("armFallback", [a]), `armFallback ${byAddr[a].hl} (its price is stopped)`, undefined, { quiet: true, waitMs: 15_000, from: beatWallet }).catch((e) => ({ error: e }));
      if (r.refused || r.error) console.error(`armFallback ${byAddr[a].hl}: refused or failed; the watcher's calls cover it`);
    }
    const due = [];
    for (const a of own) {
      if (stuck.stopped(a)) continue;
      const sp = beatSig[a];
      if (!beatOk(sp)) continue;
      const moved = movedSince(beatPrice[a], sp.price, beatMoveBps) && Date.now() - (moveTried[a] ?? 0) >= MOVE_BEAT_GAP_MS;
      if (!heartbeatDue(beats.due(a), armed[a]) && !moved) continue;
      if (moved) moveTried[a] = Date.now();
      beats.failed(a); // until it lands: a failure below is tried again after the retry time
      due.push({ a, sp });
    }
    if (!due.length) return;
    const landed = (a, sp) => (beats.sent(a), (armed[a] = false), (beatPrice[a] = sp.price), (beatFails[a] = 0));
    const failedOne = (a, why) => {
      beatFails[a] = (beatFails[a] ?? 0) + 1;
      console.error(`heartbeat ${byAddr[a].hl}: ${why}`);
      if (beatFails[a] >= 3) alertEvery(`beatfail:${a}`, 300_000, `Equator keeper: ${beatFails[a]} heartbeats in a row for ${byAddr[a].hl} failed (${why}). Route B can arm 3 minutes after the last one that landed.`);
    };
    const calls = due.map(({ a, sp }) => ({ target: pmAddr, allowFailure: true, callData: pm.interface.encodeFunctionData("heartbeat", [a, txPrice(sp, false)]) }));
    if (!mcSend || due.length === 1) {
      for (const { a, sp } of due) {
        try {
          const r = await simulateAndSend(pmAddr, pm.interface.encodeFunctionData("heartbeat", [a, txPrice(sp, false)]), `heartbeat ${byAddr[a].hl}`, undefined, { quiet: true, waitMs: 15_000, from: beatWallet });
          if (r.rc) landed(a, sp);
          else failedOne(a, r.refused ? "refused in simulation" : "not mined");
        } catch (e) {
          failedOne(a, e.shortMessage ?? e.message); // one token's failure never skips the others
        }
      }
      return;
    }
    try {
      const data = mcSend.interface.encodeFunctionData("aggregate3", [calls]);
      const r = await simulateAndSend(mcSend.target, data, `heartbeats ${due.map((d) => byAddr[d.a].hl).join(", ")}`, undefined, { quiet: true, waitMs: 15_000, from: beatWallet });
      if (!r.rc) return void due.forEach(({ a }) => failedOne(a, r.refused ? "batch refused in simulation" : "batch not mined"));
      const res = beatResults(r.rc, pm.interface, pmAddr, due.map((d) => d.a));
      for (const { a, sp } of due) res[a] ? landed(a, sp) : failedOne(a, "failed inside the batch");
    } catch (e) {
      due.forEach(({ a }) => failedOne(a, e.shortMessage ?? e.message));
    }
  };
  const heartbeatLoop = async () => {
    for (;;) {
      await sendHeartbeats().catch((e) => console.error("heartbeat", e.shortMessage ?? e.message));
      await sleep(5000);
    }
  };

  // ---------------------------------------------------------------- health
  let lastCheckAt = 0, lastScanAt = 0, gasLow = false, gasBal = null, beatGasLow = false, beatGasBal = null;
  // audit 3 change 12: both wallets. If the heartbeat wallet runs dry, heartbeats stop and WHYPE liquidates on F
  // alone (route B) while the keeper is alive.
  const checkGas = async () => {
    gasBal = await provider.getBalance(wallet.address);
    gasLow = gasBal < minGas;
    if (gasLow) alertEvery("gas", 900_000, `Equator keeper: ${wallet.address} holds ${ethers.formatEther(gasBal)} HYPE for gas, under ${ethers.formatEther(minGas)}. Top it up or it cannot liquidate or backstop.`);
    if (beatWallet.address === wallet.address) return void ((beatGasBal = gasBal), (beatGasLow = gasLow));
    beatGasBal = await provider.getBalance(beatWallet.address);
    beatGasLow = beatGasBal < minGas;
    if (beatGasLow) alertEvery("beatgas", 900_000, `Equator keeper: the heartbeat wallet ${beatWallet.address} holds ${ethers.formatEther(beatGasBal)} HYPE, under ${ethers.formatEther(minGas)}. Top it up: without heartbeats route B arms while the keeper is alive.`);
  };
  /** Healthy only when every signed token has a fresh signature, the loans were checked recently, the wallet has gas,
   *  the backstop has its USDC, the history scan is not stuck and the clock agrees with the chain. */
  const SCAN_GRACE_MS = Number(env("SCAN_GRACE_MS", "900000"));
  const health = () => {
    const nowS = Math.floor(Date.now() / 1000);
    const own = Object.entries(byAddr).filter(([a]) => !meta[a]?.pegged);
    const held = hold.holding(); // a price being checked is not served for the length of the hold: reported below, not stale
    const ages = Object.fromEntries(own.map(([a, t]) => [t.hl || a, signed[a] ? nowS - signed[a].timestamp : null]));
    const stale = own.filter(([a]) => (!signed[a] || nowS - signed[a].timestamp > 15) && !held[a] && !stuck.stopped(a)).map(([a, t]) => t.hl || a);
    const stopped = Object.keys(stuck.all()).map((a) => byAddr[a]?.hl || a);
    const checkAge = lastCheckAt ? Date.now() - lastCheckAt : null;
    const servedPegged = Object.keys(signed).filter((a) => meta[a]?.pegged); // never signed, so never served
    const backstop = backstopProblem();
    const problems = [
      ...(stale.length ? [`no fresh signature for ${stale.join(", ")}`] : []),
      ...(servedPegged.length ? [`would serve a price for the pegged ${servedPegged.join(", ")}`] : []),
      ...(checkAge === null || checkAge > Math.max(60_000, 10 * pollMs) ? ["loans not checked recently"] : []),
      ...(gasLow ? ["low gas"] : []),
      ...(beatGasLow && beatWallet.address !== wallet.address ? ["low gas on the heartbeat wallet"] : []),
      ...(stopped.length ? [`stuck-K rule stopped ${stopped.join(", ")}`] : []),
      ...(backstop ? [backstop] : []),
      ...(!caughtUp && Date.now() - catchingUpSince > SCAN_GRACE_MS ? [`still reading loan and pool history after ${Math.round((Date.now() - catchingUpSince) / 60000)} min`] : []),
      ...(Math.abs(skewS) > 10 ? [`host clock ${skewS}s off the chain`] : []),
      ...Object.entries(scanFailing).filter(([, f]) => Date.now() - f.since > 3 * scanMs).map(([what, f]) => `the ${what} scan has failed for ${Math.round((Date.now() - f.since) / 1000)} s (${f.error}): new ${what === "pool" ? "positions" : "loans"} are not seen`),
      ...(saved?.watch?.length ? [`${saved.watch.length} loans watched before the restart could not be read yet`] : []),
      ...(pool && !backstopOn ? ["this key is not the Pool's keeper: the backstop cannot run"] : []),
      ...(metaStale ? ["the token settings could not be read from PriceModule recently"] : []),
    ];
    return {
      ok: !problems.length,
      problems,
      chainId: Number(chainId),
      credit: credit.target,
      pool: pool?.target ?? null,
      priceModule: pmAddr,
      signatureAgeS: ages,
      lastCheckMsAgo: checkAge,
      lastScanMsAgo: lastScanAt ? Date.now() - lastScanAt : null,
      catchingUp: !caughtUp,
      blocksBehind: pool && poolHead !== null ? Math.max(0, poolHead - poolFrom + 1) : null,
      gas: gasBal === null ? null : ethers.formatEther(gasBal),
      heartbeatGas: beatGasBal === null ? null : ethers.formatEther(beatGasBal),
      stuckK: stopped,
      backstopUsdc: usdcBal === null ? null : ethers.formatUnits(usdcBal, meta[poolAsset].decimals),
      clockSkewS: skewS,
      watching: loans.size,
      positions: [...positions.values()].filter((p) => !p.closed).length,
      scanned: Number(scanned),
      poolFrom,
      priceGaps: gaps,
      fallbackArmed: Object.keys(armed).filter((a) => armed[a]).map((a) => byAddr[a]?.hl || a),
      heartbeatFrom: beatWallet.address,
      holding: Object.fromEntries(Object.entries(hold.holding()).map(([a, h]) => [byAddr[a]?.hl || a, { sinceMsAgo: Date.now() - h.since, why: h.why }])),
    };
  };

  http
    .createServer((req, res) => {
      try {
        res.setHeader("access-control-allow-origin", "*");
        if (req.url === "/prices") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ chainId: Number(chainId), priceModule: pmAddr, prices: publicPrices(signed, (a) => !!meta[a]?.pegged) }));
        }
        if (req.url === "/loans") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ pool: pool?.target ?? null, updated: lastCheckAt, pricesAt: lastPriceAt, positions: [...positions.values()].filter((p) => !p.closed) }));
        }
        if (req.url === "/health") {
          const h = health();
          res.writeHead(h.ok ? 200 : 503, { "content-type": "application/json" });
          return res.end(JSON.stringify(h));
        }
        res.writeHead(404).end();
      } catch (e) {
        res.writeHead(500).end();
      }
    })
    .listen(Number(env("PORT", "8080")));

  alert(`Equator keeper up: ${wallet.address}, chain ${chainId}, credit ${credit.target}`);
  // F before the first signature, so a price far under it is held from the first read (C-03)
  await checkGaps().catch((e) => console.error("first F read", e.shortMessage ?? e.message));
  gapsAt = 0;
  signLoop(); // never awaited: nothing in the work loop can hold up signing
  heartbeatLoop(); // on its own as well: liquidation work never holds a heartbeat back (ZC-H-02)

  let failures = 0, failingSince = 0;
  for (;;) {
    const t0 = Date.now();
    try {
      // New loans and positions open below their liquidation LTV, so finding them every SCAN_MS is enough. While the
      // keeper is catching up on history it scans every loop, each time for at most SCAN_BUDGET_MS, then checks.
      if (!caughtUp || Date.now() - lastScanAt >= scanMs) {
        try {
          // each scan has its own budget, so slow loan reads never starve the pool scan
          const tryScan = async (what, fn) => {
            try {
              const done = await fn(Date.now() + scanBudgetMs);
              delete scanFailing[what];
              return done;
            } catch (e) {
              scanFailing[what] ??= { since: Date.now() };
              scanFailing[what].error = e.shortMessage ?? e.message;
              console.error(`${what} scan error (resumes where it stopped)`, scanFailing[what].error);
              return false;
            }
          };
          const loansDone = await tryScan("loan", scanLoans);
          const poolDone = !pool || (await tryScan("pool", scanPool));
          const done = loansDone && poolDone;
          if (done) {
            if (!caughtUp) console.log(`caught up with the history in ${Math.round((Date.now() - catchingUpSince) / 1000)}s: ${loans.size} loans and ${positions.size} positions to watch`);
            caughtUp = true;
            lastScanAt = Date.now();
          }
        } catch (e) {
          console.error("scan error (resumes where it stopped)", e.shortMessage ?? e.message);
        }
      }
      await checkLoans();
      if (pool) await checkPool();
      lastCheckAt = Date.now();
      await checkGaps().catch((e) => console.error("price gap check", e.shortMessage ?? e.message));
      await checkGas().catch(() => {});
      await checkBackstopFunds().catch((e) => console.error("backstop funds", e.shortMessage ?? e.message));
      failures = 0;
      failingSince = 0;
    } catch (e) {
      failures++;
      failingSince ||= Date.now();
      console.error("loop error", e.shortMessage ?? e.message);
      // say it at 5 failures in a row, then every 10 minutes for as long as it lasts
      if (failures >= 5) alertEvery("loop", 600_000, `Equator keeper: ${failures} failed loops in a row for ${Math.round((Date.now() - failingSince) / 1000)}s (${e.shortMessage ?? e.message})`);
    }
    await sleep(Math.max(0, pollMs - (Date.now() - t0)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
