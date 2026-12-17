// Keeper-side price safety: the hold on a price past its band (audit C-03), the stuck-K rule and the arm timing
// (audit 3 change 3), and the heartbeat batch results (change 12).
// Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { makeHold, makeStuckK, armDue, beatResults, toE18, PM_ABI } from "./keeper.mjs";

const MIN = 60_000;

const p = (x) => toE18(String(x));
const BAND = 150n; // WHYPE's maxDeviationBps

test("C-03: a price inside the band is signed at once", () => {
  const h = makeHold(15_000);
  assert.equal(h.decide("W", { price: p(40.2), at: 0, last: { price: p(40).toString(), under: false }, feed: p(40), bandBps: BAND }).sign, true);
});

test("C-03: a jump past the band is held, and signed only after it holds for the confirm time", () => {
  const h = makeHold(15_000);
  const last = { price: p(40).toString(), under: false };
  const at = (t, x) => h.decide("W", { price: p(x), at: t, last, feed: p(40), bandBps: BAND });
  assert.equal(at(0, 35).sign, false);
  assert.equal(at(5_000, 35.1).sign, false);
  assert.equal(at(10_000, 35.1).sign, false);
  assert.ok(h.holding().W);
  const r = at(15_000, 35.2);
  assert.equal(r.sign, true);
  assert.ok(r.confirmed);
});

test("C-03: a one-read wick is never signed; the next read at the old level is signed at once", () => {
  const h = makeHold(15_000);
  const last = { price: p(40).toString(), under: false, at: -5_000 };
  const at = (t, x) => h.decide("W", { price: p(x), at: t, last, feed: p(40), bandBps: BAND });
  for (const t of [-15_000, -10_000, -5_000]) assert.equal(at(t, 40).sign, true);
  assert.equal(at(0, 34.8).sign, false);
  // fix review ZC-M-40 and ZC-M-41: the level the reads stood at 15 s ago, and most reads since, is signed
  const r = at(5_000, 40.1);
  assert.equal(r.sign, true);
  assert.equal(r.confirmed.back, true); // the alert says the price came back, not that the wick was confirmed
  // a later dip starts a new hold rather than inheriting the old one's time
  assert.equal(at(30_000, 34.8).sign, false);
  assert.equal(h.holding().W.since, 30_000);
});

test("C-03: with no reads before a wick (a fresh start), the level after it is signed once it has stood 15 s", () => {
  const h = makeHold(15_000);
  const last = { price: p(40).toString(), under: false, at: -5_000 };
  const at = (t, x) => h.decide("W", { price: p(x), at: t, last, feed: p(40), bandBps: BAND });
  assert.equal(at(0, 34.8).sign, false);
  assert.equal(at(5_000, 40.1).sign, false);
  assert.equal(at(10_000, 40.1).sign, false);
  assert.equal(at(15_000, 40.1).sign, false); // the newest read 15 s old is still the wick
  const r = at(20_000, 40.1);
  assert.equal(r.sign, true);
  assert.ok(r.confirmed);
});

test("C-03: a first price far under F is held; once confirmed, prices that follow it are not held again", () => {
  const h = makeHold(15_000);
  for (const t of [0, 5_000, 10_000]) assert.equal(h.decide("K", { price: p(0.87), at: t, last: null, feed: p(1), bandBps: 300n }).sign, false);
  const r = h.decide("K", { price: p(0.87), at: 15_000, last: null, feed: p(1), bandBps: 300n });
  assert.equal(r.sign, true);
  assert.equal(r.under, true);
  // the keeper records { under: true } for that signature: the next read is judged against it, not F again
  assert.equal(h.decide("K", { price: p(0.871), at: 20_000, last: { price: p(0.87).toString(), under: true }, feed: p(1), bandBps: 300n }).sign, true);
});

test("C-03: a token without a band is never held", () => {
  const h = makeHold(15_000);
  assert.equal(h.decide("X", { price: p(1), at: 0, last: { price: p(2).toString(), under: false }, feed: p(2), bandBps: 0n }).sign, true);
});

test("C-03: a wick and one read long after it never confirm each other: a gap in the reads restarts the hold", () => {
  const h = makeHold(15_000);
  const last = { price: p(40).toString(), under: false };
  const at = (t) => h.decide("W", { price: p(36), at: t, last, feed: p(40), bandBps: BAND, maxGapMs: 18_000 });
  assert.equal(at(0).sign, false);
  assert.equal(at(30_000).sign, false, "30 s with no reads: the hold starts again");
  assert.equal(at(35_000).sign, false);
  assert.equal(at(40_000).sign, false);
  assert.equal(at(45_000).sign, true);
});

test("audit 3: the stuck-K rule stops a K unchanged for 150 s while F sits past the band below it, and resumes on a move", () => {
  const k = makeStuckK(150_000);
  const at = (t, kp, fp) => k.track("W", { price: p(kp), at: t, feed: fp === null ? null : p(fp), bandBps: BAND });
  assert.equal(at(0, 68, 66).stopped, false);
  assert.equal(at(100_000, 68, 66).stopped, false); // not long enough
  const r = at(150_000, 68, 66); // 3% gap, past the 1.5% band
  assert.equal(r.stopped, true);
  assert.equal(r.stoppedNow, true);
  assert.equal(at(155_000, 68, 66).stoppedNow, false);
  assert.equal(k.stopped("W"), true);
  const back = at(160_000, 67.9, 66);
  assert.equal(back.resumedNow, true);
  assert.equal(back.stopped, false);
  assert.equal(k.stopped("W"), false);
});

test("fix review ZC-M-44: the stuck-K rule stops a K unchanged for 150 s whatever F shows, and never a K that moves", () => {
  const k = makeStuckK(150_000);
  const run = (tok, kp, fp) => {
    let r;
    for (let t = 0; t <= 300_000; t += 5_000) r = k.track(tok, { price: p(kp), at: t, feed: fp === null ? null : p(fp), bandBps: BAND });
    return r.stopped;
  };
  assert.equal(run("above", 66, 68), true); // F above K (a stopped relayer holds it there): K is frozen all the same
  assert.equal(run("inside", 68, 67.2), true);
  assert.equal(run("invalid", 68, null), true); // no valid F, or the feed is off: a frozen K never prices alone
  // a K that keeps moving is never stopped, whatever the gap
  for (let t = 0, i = 0; t <= 300_000; t += 5_000, i++) assert.equal(k.track("moving", { price: p(68 + (i % 2) * 0.01), at: t, feed: p(60), bandBps: BAND }).stopped, false);
});

test("audit 3: the keeper arms route B 3 minutes after its last signature, then every minute", () => {
  const last = 1_000_000;
  assert.equal(armDue({ lastSigAtMs: last, now: last + 180_000 }), false); // armFallback would revert
  assert.equal(armDue({ lastSigAtMs: last, now: last + 183_000 }), true);
  assert.equal(armDue({ lastSigAtMs: last, lastTryMs: last + 183_000, now: last + 200_000 }), false);
  assert.equal(armDue({ lastSigAtMs: last, lastTryMs: last + 183_000, now: last + 243_000 }), true);
  assert.equal(armDue({ lastSigAtMs: undefined, now: last }), false);
});

test("audit 3: each heartbeat in a Multicall3 batch is read from the receipt, so one that failed is seen", () => {
  const pm = "0x2eebc614a77103E35DDb01e586806374BB57cdda";
  const a = "0xba876237b0f021a6c6d852d6c26e107997cc5e81", b = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0";
  const iface = new ethers.Interface(PM_ABI);
  const ev = iface.encodeEventLog("KeeperHeartbeat", [a, 1n, p(68)]);
  const receipt = { logs: [{ address: pm, topics: ev.topics, data: ev.data }, { address: b, topics: ev.topics, data: ev.data }] };
  const r = beatResults(receipt, iface, pm, [a, b]);
  assert.equal(r[a], true);
  assert.equal(r[b], false); // KNTQ's call failed inside the batch; a log from another contract does not count
});
