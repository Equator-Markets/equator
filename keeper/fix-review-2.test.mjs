// Zero Cool fix review of audit 3 (commit cd3ee5b6): the keeper's signing rules.
// ZC-M-39 (a wick on the confirming read), ZC-M-40 (no reference after a start), ZC-M-41 (the old price on one read in
// four), ZC-M-44 (a frozen mark while F is invalid), ZC-M-30 (keeper side: two signatures past the band apart are never
// both usable), ZC-L-15 (failed reads inside a hold), ZC-L-19 (the first price after a frozen mark), ZC-L-21 (one failed
// Hyperliquid request), and that the new hold still signs a real move as fast as before.
// Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { makeHold, makeSignRules, fetchMarks, toE18, restoreWatch, makeLogWindow, agedPrice } from "./keeper.mjs";

const p = (x) => toE18(String(x));
const BAND = 150n; // WHYPE's maxDeviationBps
const bps = (a, b) => ((a > b ? a - b : b - a) * 10000n) / (a < b ? a : b);
const rules = () => makeSignRules({ confirmMs: 15_000, stuckMs: 150_000 });
/** Feeds reads [[seconds, price], ...] to the rules and returns the signed ones as [[seconds, price], ...]. */
const run = (r, token, reads, o = {}) => {
  const out = [];
  let prev;
  for (const [t, x] of reads) {
    const d = r.step(token, { price: p(x), at: t * 1000, feed: o.feed === undefined ? null : o.feed === null ? null : p(o.feed), bandBps: o.band ?? BAND, stuckK: o.stuckK ?? false, maxGapMs: 18_000, prevAttemptAt: prev, minSinceLastMs: o.minSinceLastMs ?? 17_000 });
    prev = t * 1000;
    if (d.sign) out.push([t, x]);
  }
  return out;
};
const seedLast = (r, token, x, atS = -5) => (r.lastSigned[token] = { price: p(x).toString(), under: false, at: atS * 1000 });

test("ZC-M-39: a wick on the read that would confirm a hold is not signed; the held price is, once the reads agree", () => {
  // the finding's case: last signed 58.6, three reads of 57.5 (1.91% away), then a one-read wick at 54
  const r = rules();
  seedLast(r, "W", 58.6);
  const signed = run(r, "W", [[0, 57.5], [5, 57.5], [10, 57.5], [15, 54], [20, 57.5], [25, 57.5], [30, 57.5]]);
  assert.deepEqual(signed.map(([, x]) => x).filter((x) => x === 54), [], "54 is never signed");
  assert.deepEqual(signed[0], [20, 57.5], "57.5 is signed as soon as most reads of the last 15 s back it");
  // without the wick the same reads confirm 57.5 at 15 s, as before
  const r2 = rules();
  seedLast(r2, "W", 58.6);
  assert.deepEqual(run(r2, "W", [[0, 57.5], [5, 57.5], [10, 57.5], [15, 57.5]]), [[15, 57.5]]);
  // the finding's keeper case: 102 after three reads of 98, last signed 100
  const r3 = rules();
  seedLast(r3, "W", 100);
  assert.deepEqual(run(r3, "W", [[0, 98], [5, 98], [10, 98], [15, 102]]), []);
});

test("ZC-M-39: over 3,000 mark sequences no signed price stands alone, and a moved price has stood 15 s at its level", () => {
  let seed = 20261216;
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let confirmations = 0, alone = 0, notStood = 0, twoSigsTooClose = 0;
  for (let s = 0; s < 3000; s++) {
    const h = makeHold(15_000);
    let level = 100, last = { price: p(100).toString(), under: false, at: -5_000 };
    const reads = [];
    let lastSig = { at: -5_000, price: p(100) };
    for (let i = 0; i < 40; i++) {
      // a random walk with jumps, and wicks that last one or two reads
      if (rnd() < 0.15) level *= 1 + (rnd() - 0.5) * 0.08;
      else level *= 1 + (rnd() - 0.5) * 0.004;
      const wick = rnd() < 0.12 ? 1 + (rnd() - 0.5) * 0.1 : 1;
      const price = p((level * wick).toFixed(6));
      const at = i * 5_000;
      const d = h.decide("W", { price, at, last, feed: null, bandBps: BAND, maxGapMs: 18_000, minSinceLastMs: 17_000 });
      reads.push({ at, price });
      if (!d.sign) continue;
      const moved = bps(price, lastSig.price) > BAND;
      if (d.confirmed) {
        confirmations++;
        // the finding's measure: a signed price more than the band away from every other read of the last 15 s
        const near = reads.filter((x) => x.at >= at - 15_000 && x.at < at);
        if (!near.some((x) => bps(x.price, price) <= BAND)) alone++;
        // and the stronger one: a signed price past the band from the last signed one was read at that level 15 s
        // or more before, unless the reads of those 15 s moved in steps of at most the band (a steady move)
        if (moved) {
          const window = reads.filter((x) => x.at >= at - 15_000);
          const steady = window.every((x, j) => j === 0 || bps(x.price, window[j - 1].price) <= BAND);
          if (!steady && !reads.some((x) => x.at <= at - 15_000 && bps(x.price, price) <= BAND)) notStood++;
        }
      }
      // ZC-M-30, keeper side: a signature more than the band from the one before it comes at least 17 s after it,
      // so the contracts no longer accept the older one for a liquidation (keeperMaxAge 15 s)
      if (moved && at - lastSig.at < 17_000) twoSigsTooClose++;
      lastSig = { at, price };
      last = { price: price.toString(), under: false, at };
    }
  }
  assert.ok(confirmations > 1000, `the sequences exercise the hold (${confirmations} confirmations)`);
  assert.equal(alone, 0);
  assert.equal(notStood, 0);
  assert.equal(twoSigsTooClose, 0);
});

test("a second level inside an open hold is not confirmed early: it too needs 15 s at its level", () => {
  // last signed 100. A one-read wick at 96 opens a hold, the price is back for one read, then stands at 103
  const r = rules();
  seedLast(r, "W", 100, -20);
  const signed = run(r, "W", [[-15, 100], [-10, 100], [-5, 100], [0, 96], [5, 100], [10, 103], [15, 103], [20, 103], [25, 103], [30, 103]], { feed: null });
  assert.deepEqual(signed.filter(([, x]) => x === 96), []);
  // 103 is first read at 10 s: three reads of it at 20 s are not enough, it is signed at 25 s
  assert.deepEqual(signed.filter(([, x]) => x === 103)[0], [25, 103]);
  // the read back at 100 right after the wick is signed at once: that level has the last 15 s behind it
  assert.ok(signed.some(([t, x]) => t === 5 && x === 100));
});

test("with every other read failed, a wick that shows twice is still not signed: three reads must all agree", () => {
  // reads 10 s apart (each one in between failed): 60, 60, wick 54, 60, wick 54, 60, 60, 60
  const h = makeHold(15_000);
  let last = { price: p(60).toString(), under: false, at: -10_000 };
  const signedAt = [];
  [60, 60, 54, 60, 54, 60, 60, 60].forEach((x, i) => {
    const at = i * 10_000;
    const d = h.decide("W", { price: p(x), at, last, feed: null, bandBps: BAND, maxGapMs: 18_000, prevAttemptAt: at - 5_000 });
    if (d.sign) (signedAt.push([at / 1000, x]), (last = { price: p(x).toString(), under: false, at }));
  });
  assert.ok(signedAt.every(([, x]) => x === 60), "the wick was signed");
  assert.deepEqual(signedAt.map(([t]) => t), [0, 10, 70]); // 60 is signed again once three reads in a row show it
});

test("ZC-M-40: with no last signed price and no valid F, the first read is held, and a wick on it is never signed", () => {
  // a start with F invalid: the first read is a wick at 54, the market is at 57.5
  const signed = run(rules(), "W", [[0, 54], [5, 57.5], [10, 57.5], [15, 57.5], [20, 57.5]], { feed: null });
  assert.deepEqual(signed.filter(([, x]) => x === 54), []);
  assert.deepEqual(signed[0], [20, 57.5], "57.5 was first read at 5 s: it is signed 15 s later");
  // a first read that is not a wick is signed after 15 s
  assert.deepEqual(run(rules(), "W", [[0, 57.5], [5, 57.5], [10, 57.5], [15, 57.5]], { feed: null }), [[15, 57.5]]);
  // the same after 600 s without a signature
  const r = rules();
  seedLast(r, "W", 58, -700);
  assert.deepEqual(run(r, "W", [[0, 54], [5, 57.5], [10, 57.5], [15, 57.5], [20, 57.5]], { feed: null }), [[20, 57.5]]);
  // with a valid F within the band of the first read, it is signed at once: a restart costs no hold
  assert.deepEqual(run(rules(), "W", [[0, 57.5], [5, 57.6]], { feed: 57.9 }), [[0, 57.5], [5, 57.6]]);
  // a valid F that does not back the first read (a wick against F) holds it
  assert.deepEqual(run(rules(), "W", [[0, 54], [5, 57.5], [10, 57.5], [15, 57.5]], { feed: 57.6 }).filter(([, x]) => x === 54), []);
});

test("ZC-M-41: the old price on one read in four neither gets signed again nor keeps the market's price unsigned", () => {
  // the finding's case: band 3%, last signed 0.17, the market at 0.16, the mark back at 0.17 on every fourth read
  const r = rules();
  seedLast(r, "K", 0.17);
  const reads = [];
  for (let i = 0; i < 6 * 3600 / 5; i++) reads.push([i * 5, i % 4 === 3 ? 0.17 : 0.16]);
  const signed = run(r, "K", reads, { band: 300n, feed: 0.16 });
  assert.equal(signed.filter(([, x]) => x === 0.17).length, 0, "0.17 is never signed again");
  assert.deepEqual(signed[0], [20, 0.16], "0.16 is signed 20 s after the first read of it");
  // and it keeps being signed on every read of it: never more than 10 s between two signatures over the 6 hours
  for (let i = 1; i < signed.length; i++) assert.ok(signed[i][0] - signed[i - 1][0] <= 10, `gap at ${signed[i][0]} s`);
  assert.ok(signed.length >= (reads.length * 3) / 4 - 4);
  // without the old reads, 0.16 confirms after 15 s, as before
  const r2 = rules();
  seedLast(r2, "K", 0.17);
  assert.deepEqual(run(r2, "K", [[0, 0.16], [5, 0.16], [10, 0.16], [15, 0.16]], { band: 300n, feed: 0.16 })[0], [15, 0.16]);
});

test("ZC-M-41, the other way round: a wick on one read in four is never signed, and the market's price still is", () => {
  const r = rules();
  seedLast(r, "W", 60);
  const reads = [];
  for (let i = 0; i < 720; i++) reads.push([i * 5, i % 4 === 3 ? 57 : 60]);
  const signed = run(r, "W", reads, { feed: 60 });
  assert.equal(signed.filter(([, x]) => x === 57).length, 0);
  for (let i = 1; i < signed.length; i++) assert.ok(signed[i][0] - signed[i - 1][0] <= 10);
});

test("ZC-M-44 and ZC-L-19: a frozen mark is not signed whatever F shows, and the first price after it is not held against it", () => {
  for (const feed of [null, 70, 62, 55]) {
    const r = rules();
    seedLast(r, "W", 62);
    const reads = [];
    for (let t = 0; t <= 400; t += 5) reads.push([t, 62]);
    const signed = run(r, "W", reads, { feed, stuckK: true });
    assert.ok(signed.at(-1)[0] < 150, `F ${feed}: nothing is signed once the mark has been frozen for 150 s`);
    assert.equal(r.stuck.stopped("W"), true);
    // the mark moves again, 4% higher: with a valid F within the band of it, it is signed at once (ZC-L-19)
    const d = r.step("W", { price: p(64.5), at: 405_000, feed: p(64.6), bandBps: BAND, stuckK: true, maxGapMs: 18_000, prevAttemptAt: 400_000 });
    assert.equal(d.resumedNow, true);
    assert.equal(d.sign, true);
  }
  // with no valid F the first price after the frozen mark is held like the first price after a start (ZC-M-40)
  const r = rules();
  const reads = [];
  for (let t = 0; t <= 200; t += 5) reads.push([t, 62]);
  run(r, "W", reads, { feed: null, stuckK: true });
  assert.deepEqual(run(r, "W", [[205, 64.5], [210, 64.5], [215, 64.5], [220, 64.5]], { feed: null, stuckK: true }), [[220, 64.5]]);
  // a mark that moves by the smallest step is never stopped
  const r2 = rules();
  const moving = [];
  for (let t = 0; t <= 600; t += 5) moving.push([t, 62 + ((t / 5) % 2) * 0.001]);
  assert.equal(run(r2, "W", moving, { feed: 62, stuckK: true }).length, moving.length);
});

test("ZC-L-15: failed Hyperliquid reads inside a hold do not restart it; a keeper that stopped reading does", () => {
  const h = () => makeHold(15_000);
  const last = { price: p(40).toString(), under: false, at: -5_000 };
  const step = (hh, t, attempt) => hh.decide("W", { price: p(36), at: t, last, feed: p(40), bandBps: BAND, maxGapMs: 18_000, prevAttemptAt: attempt });
  // one failed read (at 10 s): the next good read comes at 20 s, and confirms with three good reads over 20 s
  let hh = h();
  assert.equal(step(hh, 0).sign, false);
  assert.equal(step(hh, 5_000, 0).sign, false);
  assert.equal(step(hh, 20_000, 10_000).sign, true);
  // two failed reads in a row (at 10 s and 20 s, the back-off doubled): the next good read at 35 s still confirms
  hh = h();
  assert.equal(step(hh, 0).sign, false);
  assert.equal(step(hh, 5_000, 0).sign, false);
  const r = step(hh, 35_000, 20_000);
  assert.equal(r.sign, true, "three good reads over 35 s agree: the hold was not restarted");
  assert.equal(r.confirmed.since, 0);
  // no attempt at all for 30 s (the keeper itself stopped): the hold starts again
  hh = h();
  assert.equal(step(hh, 0).sign, false);
  assert.equal(step(hh, 30_000, 0).sign, false);
  assert.equal(hh.holding().W.since, 30_000);
});

test("the new hold signs a real move as fast as before: a jump that stays, a slide, and a fall in steps", () => {
  // a jump that stays: signed at 15 s
  let r = rules();
  seedLast(r, "W", 40);
  assert.deepEqual(run(r, "W", [[0, 35], [5, 35.1], [10, 35.1], [15, 35.2]], { feed: 40 }), [[15, 35.2]]);
  // a jump and then a slide of 1.4% a read (17% a minute): no read is past the band from the one before it
  r = rules();
  seedLast(r, "W", 40);
  assert.deepEqual(run(r, "W", [[0, 38], [5, 37.47], [10, 36.95], [15, 36.44]], { feed: 40 }), [[15, 36.44]]);
  // a slide of 0.5% a read from the last signed price never opens a hold: every read is signed
  r = rules();
  seedLast(r, "W", 40);
  const slide = [];
  for (let i = 0; i < 40; i++) slide.push([i * 5, Number((40 * 0.995 ** (i + 1)).toFixed(6))]);
  assert.equal(run(r, "W", slide, { feed: null }).length, slide.length);
  // a fall of 2% on every read for 30 s is not signed while it lasts, and is signed 15 s after it stops falling
  r = rules();
  seedLast(r, "W", 40);
  const fall = [[0, 39.2], [5, 38.4], [10, 37.6], [15, 36.9], [20, 36.1], [25, 35.4], [30, 34.7], [35, 34.7], [40, 34.7], [45, 34.7]];
  assert.deepEqual(run(r, "W", fall, { feed: 40 }), [[45, 34.7]]);
  // a wick and then the old price: only the wick is skipped, the next read at the old level is signed at once
  r = rules();
  seedLast(r, "W", 40, -20);
  assert.deepEqual(run(r, "W", [[-15, 40], [-10, 40], [-5, 40], [0, 37], [5, 40], [10, 40.01]], { feed: 40 }), [[-15, 40], [-10, 40], [-5, 40], [5, 40], [10, 40.01]]);
  // the same right after a start, with no earlier reads to back the old level: it is signed 15 s after its first read
  r = rules();
  seedLast(r, "W", 40);
  assert.deepEqual(run(r, "W", [[0, 37], [5, 40], [10, 40.01], [15, 40.02], [20, 40.02]], { feed: 40 }), [[20, 40.02]]);
});

test("ZC-M-30, keeper side: a price past the band is not signed while the signature before it can still liquidate", () => {
  // reads 1 s apart (a keeper set to a short period): the move is confirmed only 17 s after the last signature
  const r = rules();
  seedLast(r, "W", 40, 0);
  const reads = [];
  for (let t = 1; t <= 20; t++) reads.push([t, 30]);
  assert.deepEqual(run(r, "W", reads, { feed: 30 })[0], [17, 30]);
});

test("ZC-L-21: a failed spot request leaves the perp marks usable", async () => {
  const real = globalThis.fetch;
  const perp = [{ universe: [{ name: "HYPE" }] }, [{ markPx: "62.1" }]];
  const spot = [{ universe: [{ name: "@1", tokens: [1, 0] }], tokens: [{ index: 0, name: "USDC" }, { index: 1, name: "KNTQ" }] }, [{ coin: "@1", markPx: "0.17" }]];
  const serve = (failing) => async (_url, o) => {
    const type = JSON.parse(o.body).type;
    if (failing.includes(type)) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => (type === "metaAndAssetCtxs" ? perp : spot) };
  };
  try {
    globalThis.fetch = serve([]);
    let m = await fetchMarks({ spot: true });
    assert.equal(m.perp.HYPE, "62.1");
    assert.equal(m.spot.KNTQ, "0.17");
    assert.equal(m.failed, null);
    globalThis.fetch = serve(["spotMetaAndAssetCtxs"]);
    m = await fetchMarks({ spot: true });
    assert.equal(m.perp.HYPE, "62.1", "the HYPE mark is still returned");
    assert.equal(m.spot.KNTQ, undefined);
    assert.equal(m.failed.market, "spot");
    globalThis.fetch = serve(["metaAndAssetCtxs"]);
    m = await fetchMarks({ spot: true });
    assert.equal(m.perp.HYPE, undefined);
    assert.equal(m.spot.KNTQ, "0.17");
    assert.equal(m.failed.market, "perp");
    globalThis.fetch = serve(["metaAndAssetCtxs", "spotMetaAndAssetCtxs"]);
    await assert.rejects(fetchMarks({ spot: true }));
    globalThis.fetch = serve(["metaAndAssetCtxs"]);
    await assert.rejects(fetchMarks({ spot: false }), "with no spot token, a failed perp request is a failed read");
  } finally {
    globalThis.fetch = real;
  }
});

test("ZC-M-43: a watched loan that could not be read after a restart stays on the list", () => {
  const active = { status: 1n, t: { thresholdBps: 8000n } }, repaid = { status: 2n, t: { thresholdBps: 8000n } }, plain = { status: 1n, t: { thresholdBps: 0n } };
  const isWatched = (L) => L.status === 1n && L.t.thresholdBps > 0n;
  // the finding's case: the read of every loan fails once
  let r = restoreWatch([7n, 8n, 9n], [undefined, undefined, undefined], isWatched);
  assert.deepEqual(r, { watch: [], unread: ["7", "8", "9"] });
  // the next loop reads them: the active threshold loans are watched, and nothing is left unread
  r = restoreWatch([7n, 8n, 9n], [active, repaid, plain], isWatched);
  assert.deepEqual(r.watch, [[7n, active]]);
  assert.deepEqual(r.unread, []);
  // one failed read among good ones keeps only that loan for the next loop
  r = restoreWatch([7n, 8n, 9n], [active, undefined, active], isWatched);
  assert.deepEqual(r.watch.map(([id]) => id), [7n, 9n]);
  assert.deepEqual(r.unread, ["8"]);
});

test("ZC-M-42: a block range with too many logs is read in halves, down to one block, and the window grows back", async () => {
  // an RPC that refuses more than 10,000 logs in one answer; 10,001 Borrowed logs sit in blocks 2,000 to 2,999
  const logsIn = (from, to) => { let n = 0; for (let b = Math.max(from, 2000); b <= Math.min(to, 2999); b++) n += b === 2999 ? 11 : 10; return n; };
  const getLogs = async (from, to) => { const n = logsIn(from, to); if (n > 10000) throw Object.assign(new Error("query returned more than 10000 results"), { code: -32005 }); return n; };
  const w = makeLogWindow(5000);
  let from = 0, read = 0, calls = 0;
  const head = 20000;
  while (from <= head) {
    const to = Math.min(head, from + w.span() - 1);
    calls++;
    let n;
    try { n = await getLogs(from, to); w.ok(); } catch { assert.equal(w.refused(), true); continue; }
    read += n;
    from = to + 1;
  }
  assert.equal(read, 10001, "every log was read");
  assert.equal(w.span(), 5000, "the window is back at its full size");
  assert.ok(calls < 20);
  // one block that can't be read at all: the window stops at one block and says so
  const w2 = makeLogWindow(5000);
  let halvings = 0;
  while (w2.refused()) halvings++;
  assert.equal(w2.span(), 1);
  assert.equal(halvings, 12);
  assert.equal(w2.refused(), false);
});

test("ZC-M-09, M-37: only a refusal for the age of the keeper price is tried again at once", () => {
  const sel = (e) => ethers.id(e).slice(0, 10);
  assert.equal(agedPrice({ data: sel("StaleKeeperPrice()") }), true);
  assert.equal(agedPrice({ data: sel("OldKeeperPrice()") }), true);
  assert.equal(agedPrice({ info: { error: { data: sel("OldKeeperPrice()") } }, shortMessage: "execution reverted" }), true);
  assert.equal(agedPrice({ shortMessage: 'execution reverted (unknown custom error) data="' + sel("StaleKeeperPrice()") + '"' }), true);
  assert.equal(agedPrice({ data: sel("Healthy()") }), false);
  assert.equal(agedPrice({ data: sel("StaleFeed(address)") + "00".repeat(32) }), false);
  assert.equal(agedPrice({ shortMessage: "missing revert data" }), false);
  assert.equal(agedPrice(undefined), false);
});

test("ZC-M-30: the host clock is measured against the chain from each mined transaction", async () => {
  const { clockSkewS } = await import("./keeper.mjs");
  // sent at 1000.2 s, seen mined at 1001.4 s
  assert.equal(clockSkewS({ sentAtMs: 1_000_200, minedAtMs: 1_001_400, blockTs: 1000 }), 0); // the block is from the same second
  assert.equal(clockSkewS({ sentAtMs: 1_000_200, minedAtMs: 1_001_400, blockTs: 1001 }), 0);
  assert.equal(clockSkewS({ sentAtMs: 1_000_200, minedAtMs: 1_001_400, blockTs: 1002 }), 0);
  assert.equal(clockSkewS({ sentAtMs: 1_000_200, minedAtMs: 1_001_400, blockTs: 994 }), 6); // stamped before we sent: we are ahead
  assert.equal(clockSkewS({ sentAtMs: 1_000_200, minedAtMs: 1_001_400, blockTs: 1009 }), -7); // stamped after we saw it: we are behind
  // a send that waited 20 s in the queue hides a clock that is ahead, and never invents one
  assert.equal(clockSkewS({ sentAtMs: 980_000, minedAtMs: 1_001_400, blockTs: 994 }), 0);
});

test("ZC-M-30: one signature per token per second, so PriceModule can always tell the newer price (from the review)", async () => {
  const { secondTaken } = await import("./keeper.mjs");
  assert.equal(secondTaken(undefined, 1000), false); // nothing signed yet
  assert.equal(secondTaken(1000, 1001), false); // the next second
  assert.equal(secondTaken(1000, 1000), true); // the same second: not signed again, whatever the price
  assert.equal(secondTaken(1000, 999), true); // an older read never replaces a newer signature
});
