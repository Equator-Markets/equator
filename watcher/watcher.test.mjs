// The watcher's rules (audit 3, fix plan v7 change 6). Run with: npm test (in watcher).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ethers } from "ethers";
import { shouldArm, makeStuckF, gapBps, problemsOf, capLevel, describeCall, ownerEventText, usdcCheck, pick, makeAlerts, OWNER_CALLS } from "./watcher.mjs";

const p = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

test("route B is armed only after 3 minutes of silence, then every minute, and never for a token with it off", () => {
  const base = { routeB: true, lastAlive: 1000, silenceS: 180 };
  assert.equal(shouldArm({ ...base, nowS: 1180, nowMs: 0 }), false); // armFallback would revert
  assert.equal(shouldArm({ ...base, nowS: 1181, nowMs: 100_000 }), true);
  assert.equal(shouldArm({ ...base, nowS: 1200, lastTryMs: 100_000, nowMs: 130_000 }), false);
  assert.equal(shouldArm({ ...base, nowS: 1250, lastTryMs: 100_000, nowMs: 160_000 }), true);
  assert.equal(shouldArm({ ...base, routeB: false, nowS: 5000, nowMs: 1e9 }), false);
});

test("a stuck F: unchanged for 5 minutes while K fell past the band under it", () => {
  const s = makeStuckF(300_000);
  assert.equal(s.track("W", { f: p(68), k: p(68), at: 0, bandBps: 150n }).stuck, false);
  assert.equal(s.track("W", { f: p(68), k: p(64), at: 200_000, bandBps: 150n }).stuck, false); // not long enough
  const r = s.track("W", { f: p(68), k: p(64), at: 300_000, bandBps: 150n });
  assert.equal(r.stuck, true);
  // F moves: the clock starts again
  assert.equal(s.track("W", { f: p(64.1), k: p(64), at: 310_000, bandBps: 150n }).stuck, false);
  // K above F, or inside the band, is not a stuck F
  const t = makeStuckF(300_000);
  t.track("K", { f: p(1), k: p(1), at: 0, bandBps: 300n });
  assert.equal(t.track("K", { f: p(1), k: p(1.2), at: 400_000, bandBps: 300n }).stuck, false);
  assert.equal(t.track("K", { f: p(1), k: p(0.98), at: 400_000, bandBps: 300n }).stuck, false);
  // an invalid F resets it
  assert.equal(t.track("K", { f: 0n, k: p(0.5), at: 500_000, bandBps: 300n }).stuck, false);
});

test("the K–F gap is in bps of the lower price, and 0 when one is missing", () => {
  assert.equal(gapBps(p(100), p(103)), 300n);
  assert.equal(gapBps(p(103), p(100)), 300n);
  assert.equal(gapBps(undefined, p(1)), 0n);
  assert.equal(gapBps(p(1), 0n), 0n);
});

test("/health lists every condition, and is ok with none", () => {
  assert.deepEqual(problemsOf({ tokens: [{ name: "WHYPE", bandBps: 150n, gapBps: 100n, fValid: true }], lowWallets: [], errors: [] }), []);
  const out = problemsOf({
    tokens: [
      { name: "WHYPE", bandBps: 150n, gapBps: 400n, armed: true, open: true, silentS: 400, fValid: true },
      { name: "KNTQ", bandBps: 300n, gapBps: 0n, fValid: false, kAloneWithF: false, feedOff: true },
      { name: "X", bandBps: 300n, gapBps: 0n, fValid: true, kAloneWithF: true, stuckF: true, stuckForS: 320, fallBps: 400n, oldFeeds: ["X's RedStone answer is 300 min old (limit 370 min)"] },
    ],
    lowWallets: ["the keeper's heartbeat wallet 0x1 holds 0.1 HYPE (under 0.5)"],
    errors: ["keeper /prices not readable (x)"],
  });
  for (const want of ["route B armed and open", "K and F 4% apart", "KNTQ: no valid F", '"feed off" is on', '"K alone" is on', "F unchanged for 320s", "300 min old", "heartbeat wallet", "/prices not readable"]) {
    assert.ok(out.some((x) => x.includes(want)), want);
  }
});

test("capLevel: the highest level of the cap the debt has reached", () => {
  const cap = 100_000n * 10n ** 6n;
  assert.equal(capLevel(79_999n * 10n ** 6n, cap), 0);
  assert.equal(capLevel(80_000n * 10n ** 6n, cap), 8000);
  assert.equal(capLevel(94_999n * 10n ** 6n, cap), 8000);
  assert.equal(capLevel(95_000n * 10n ** 6n, cap), 9500);
  assert.equal(capLevel(cap, cap), 9500);
  assert.equal(capLevel(10n, 0n), 0); // no cap set
});

// Fix review of audit 3: the owner timelock's alerts, route B on an old answer, ZC-M-35 and the unknown state.
const POOL = "0x00000000000000000000000000000000000000a1";
const PM = "0x00000000000000000000000000000000000000a2";
const WHYPE = "0x00000000000000000000000000000000000000a3";
const NAMES = { [POOL]: "EquatorPool", [PM]: "PriceModule", [WHYPE]: "WHYPE" };

test("an owner call is said in words: contract, function, arguments, token names", () => {
  const curve = OWNER_CALLS.encodeFunctionData("setCurve", [{ baseBps: 100, kinkRateBps: 800, maxRateBps: 50000, kinkUtilBps: 8000 }]);
  assert.equal(describeCall(POOL, curve, NAMES), "EquatorPool.setCurve((100, 800, 50000, 8000))");
  const feedOff = OWNER_CALLS.encodeFunctionData("setFeedOff", [WHYPE, true]);
  assert.equal(describeCall(PM, feedOff, NAMES), "PriceModule.setFeedOff(WHYPE, true)");
  const list = OWNER_CALLS.encodeFunctionData("setAllowedTokens", [[WHYPE, "0x00000000000000000000000000000000000000B4"], true]);
  assert.equal(describeCall(POOL, list, NAMES), "EquatorPool.setAllowedTokens((WHYPE, 0x00000000000000000000000000000000000000B4), true)");
  assert.equal(describeCall(POOL, OWNER_CALLS.encodeFunctionData("pause", []), NAMES), "EquatorPool.pause()");
  // a target and a call this watcher does not know are shown, never dropped
  const odd = describeCall("0x00000000000000000000000000000000000000C5", "0xdeadbeef00", NAMES);
  assert.match(odd, /^0x00000000000000000000000000000000000000C5\.call 0xdeadbeef \(a function this watcher does not know; data 0xdeadbeef00\)$/);
});

test("every owner function of the four contracts is known to the watcher", () => {
  for (const f of ["configureToken", "configurePegged", "setUsdToken", "disableToken", "setKeeperSigner", "setKeeperMaxAge", "setRouteB", "setKeeperAlone", "setFeedOff", "setMarket", "disableMarket", "setLiquidationsPaused", "reallocate", "setCurve", "setReserve", "setMinDebt", "setKeeper", "impairMarket", "pause", "unpause", "transferOwnership", "acceptOwnership", "renounceOwnership", "setAllowedTokens", "setThresholdToken", "setFee", "setInterestFee", "setMinPrincipal", "setCaps"]) assert.ok(OWNER_CALLS.getFunction(f), f);
});

test("the timelock's events and a signer change become alerts that say what, when, and what to do", () => {
  const data = OWNER_CALLS.encodeFunctionData("setMarket", [WHYPE, 7500, 8000, 7000, 8500, 600, 25_000_000_000n]);
  const s = ownerEventText({ name: "Scheduled", id: "0x01", target: POOL, data, readyAt: 1_800_000_000, tx: "0xabc" }, NAMES);
  assert.match(s, /OWNER CALL SCHEDULED through the timelock: EquatorPool\.setMarket\(WHYPE, 7500, 8000, 7000, 8500, 600, 25000000000\)/);
  assert.match(s, /can run from 2027-01-15 08:00 UTC/);
  assert.match(s, /Tx 0xabc$/);
  assert.match(ownerEventText({ name: "Ready", target: POOL, data, readyAt: 1_800_000_000 }, NAMES), /can run from now/);
  assert.match(ownerEventText({ name: "Executed", target: POOL, data, tx: "0x1" }, NAMES), /EquatorPool\.setMarket\(.*was executed/);
  // Cancelled carries only the id: the call is the one remembered from its Scheduled event, or the id itself
  assert.match(ownerEventText({ name: "Cancelled", id: "0x01" }, NAMES, "EquatorPool.pause()"), /scheduled owner call EquatorPool\.pause\(\) was cancelled/);
  assert.match(ownerEventText({ name: "Cancelled", id: "0x01" }, NAMES), /the call with id 0x01 was cancelled/);
  assert.match(ownerEventText({ name: "Instant", target: POOL, data: OWNER_CALLS.encodeFunctionData("pause", []) }, NAMES), /owner call at once through the timelock: EquatorPool\.pause\(\)/);
  const k = ownerEventText({ name: "KeeperSignerSet", signer: "0x00000000000000000000000000000000000000d6", tx: "0x2" }, NAMES);
  assert.match(k, /PRICE SIGNER WAS CHANGED to 0x00000000000000000000000000000000000000d6/);
  assert.match(k, /24 hours/);
});

test("ZC-M-35: RedStone's USDC answer against the market: fine, 1% alert, 2% route B off, and unknown is not fine", () => {
  assert.deepEqual(usdcCheck(0.9998, [0.9998, 0.99984]), { state: "fine", devBps: 0, sources: 2 });
  assert.equal(usdcCheck(1.0, [0.9895, 0.9999]).state, "warn"); // the worst source counts
  assert.equal(usdcCheck(1.0, [0.9999, null]).state, "fine"); // one source down: the other still answers
  assert.equal(usdcCheck(1.0, [0.979, 0.98]).state, "off");
  assert.equal(usdcCheck(0.97, [1.0, 1.0]).state, "off"); // either direction
  assert.equal(usdcCheck(1.0, [null, null]).state, "unknown");
  assert.equal(usdcCheck(1.0, []).state, "unknown");
  assert.equal(usdcCheck(null, [1.0]).state, "unknown");
  assert.equal(usdcCheck(0, [1.0]).state, "unknown");
  assert.equal(usdcCheck(1.0, [NaN, 0, -1]).state, "unknown");
});

test("a market rate is read from a JSON answer by its path, and anything else is null", () => {
  assert.equal(pick({ result: { USDCUSD: { c: ["0.99980000", "5.0"] } } }, "result.USDCUSD.c.0"), 0.9998);
  assert.equal(pick({ last: "0.99984" }, "last"), 0.99984);
  assert.equal(pick({ error: ["EGeneral:Too many requests"] }, "result.USDCUSD.c.0"), null);
  assert.equal(pick({ last: "" }, "last"), null);
  assert.equal(pick({ last: "abc" }, "last"), null);
  assert.equal(pick(null, "last"), null);
});

test("health: an unknown reading is a problem, never fine (ZC-I-07, ZC-I-14)", () => {
  const row = { name: "WHYPE", bandBps: 150n, gapBps: 0n, fValid: true, fState: "valid", gapState: "known" };
  assert.deepEqual(problemsOf({ tokens: [row] }), []);
  assert.deepEqual(problemsOf({ tokens: [{ ...row, fValid: false, fState: "unknown" }] }), ["WHYPE: F could not be read (unknown, not fine)"]);
  assert.deepEqual(problemsOf({ tokens: [{ ...row, fValid: false, fState: "invalid" }] }), ["WHYPE: no valid F"]);
  assert.deepEqual(problemsOf({ tokens: [{ ...row, gapState: "unknown" }] }), ["WHYPE: no keeper price to compare with F (gap unknown, not fine)"]);
  assert.deepEqual(problemsOf({ tokens: [{ ...row, routeBOld: 95 }] }), ["WHYPE: route B is open on a RedStone answer 95s old"]);
  assert.deepEqual(problemsOf({ tokens: [row], usdc: { state: "unknown" } }), ["USDC market rate could not be compared with RedStone's answer (unknown, not fine)"]);
  assert.deepEqual(problemsOf({ tokens: [row], usdc: { state: "off", devBps: 250 } }), ["RedStone's USDC answer is 2.5% from the market rate: turn route B off"]);
  assert.deepEqual(problemsOf({ tokens: [row], usdc: { state: "fine", devBps: 2 } }), []);
  assert.deepEqual(problemsOf({ tokens: [row], usdc: null }), []);
});

// ---------------------------------------------------------------- the alert sender
/** A webhook that answers from a script: "ok", a status number, [status, retryAfter], or "down" (the request throws). */
function hookOf(script) {
  const got = [];
  const waits = [];
  const logs = [];
  const post = async (_url, text) => {
    got.push(text);
    const a = script.length ? script.shift() : "ok";
    if (a === "down") throw new Error("fetch failed");
    const [status, retryAfter] = Array.isArray(a) ? a : [a === "ok" ? 200 : a];
    return { ok: status >= 200 && status < 300, status, headers: { get: (h) => (h === "retry-after" ? retryAfter ?? null : null) } };
  };
  return { got, waits, logs, opts: { webhook: "http://hook/", post, wait: async (ms) => void waits.push(ms), log: (x) => logs.push(x) } };
}

test("an alert that did not arrive is sent again, and the ones behind it keep their order", async () => {
  const h = hookOf(["down", "down", "ok"]);
  const a = makeAlerts(h.opts);
  a.send("first");
  a.send("second");
  a.send("third");
  await a.idle();
  assert.deepEqual(h.got, ["first", "first", "first", "second", "third"]);
  assert.deepEqual(h.waits, [1000, 2000]);
  assert.deepEqual(a.state, { queued: 0, lost: 0, lastLostAt: null });
});

test("a rate limit and a server error count as not arrived; Retry-After is kept, up to the limit", async () => {
  const h = hookOf([[429, "7"], [429, "600"], 503, 408, "ok"]);
  const a = makeAlerts(h.opts);
  a.send("x");
  await a.idle();
  assert.equal(h.got.length, 5);
  assert.deepEqual(h.waits, [7000, 30_000, 4000, 8000]);
  assert.equal(a.state.lost, 0);
});

test("an alert is given up after five tries, counted and logged, and the next one still goes out", async () => {
  const h = hookOf(["down", "down", 500, "down", "down"]);
  const a = makeAlerts(h.opts);
  a.send("gone");
  a.send("next");
  await a.idle();
  assert.deepEqual(h.got, ["gone", "gone", "gone", "gone", "gone", "next"]);
  assert.deepEqual(h.waits, [1000, 2000, 4000, 8000]);
  assert.equal(a.state.lost, 1);
  assert.ok(a.state.lastLostAt > 0);
  assert.ok(h.logs.some((l) => /^alert lost \(fetch failed, 5 tries\): gone$/.test(l)));
});

test("a webhook that refuses the request itself is not tried again", async () => {
  const h = hookOf([404]);
  const a = makeAlerts(h.opts);
  a.send("bad hook");
  a.send("after");
  await a.idle();
  assert.deepEqual(h.got, ["bad hook", "after"]);
  assert.deepEqual(h.waits, []);
  assert.equal(a.state.lost, 1);
});

test("the sender starts again after it has gone quiet, and nothing is sent without a webhook", async () => {
  const h = hookOf([]);
  const a = makeAlerts(h.opts);
  a.send("one");
  await a.idle();
  a.send("two");
  await a.idle();
  assert.deepEqual(h.got, ["one", "two"]);
  const none = hookOf([]);
  const b = makeAlerts({ ...none.opts, webhook: undefined });
  b.send("nobody");
  await b.idle();
  assert.deepEqual(none.got, []);
});

test("with too many waiting, the oldest waiting alert is dropped and counted, not the one being sent", async () => {
  const h = hookOf([]);
  let release;
  const held = new Promise((r) => (release = r));
  const post = h.opts.post;
  const a = makeAlerts({ ...h.opts, maxQueue: 3, post: async (u, t) => (await held, post(u, t)) });
  for (const t of ["a", "b", "c", "d"]) a.send(t);
  assert.equal(a.state.queued, 3);
  release();
  await a.idle();
  assert.deepEqual(h.got, ["a", "c", "d"]);
  assert.equal(a.state.lost, 1);
  assert.ok(h.logs.includes("alert lost (too many waiting): b"));
});

test("against a real webhook: a dropped connection and a rate limit are tried again, and the alert arrives once", async () => {
  let n = 0;
  const arrived = [];
  const hook = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      n++;
      if (n === 1) return req.socket.destroy();
      if (n === 2) return res.writeHead(429, { "retry-after": "0" }).end();
      arrived.push(JSON.parse(b));
      res.writeHead(204).end();
    });
  });
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  try {
    const a = makeAlerts({ webhook: `http://127.0.0.1:${hook.address().port}/`, baseMs: 5, log: () => {} });
    a.send("route B armed");
    a.send("closed again");
    await a.idle();
    assert.equal(n, 4);
    assert.deepEqual(arrived, [{ text: "route B armed", content: "route B armed" }, { text: "closed again", content: "closed again" }]);
    assert.equal(a.state.lost, 0);
  } finally {
    hook.close();
  }
});
