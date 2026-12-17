// Audit ZC-M-02: heartbeats are never held back for long. Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { makeHeartbeatClock } from "./keeper.mjs";

test("a token is due at once, then every minute after a heartbeat lands", () => {
  let t = 0;
  const c = makeHeartbeatClock(() => t);
  assert.equal(c.due("w"), true);
  c.sent("w");
  t = 59_999;
  assert.equal(c.due("w"), false);
  t = 60_000;
  assert.equal(c.due("w"), true);
});

test("a refused or failed heartbeat is tried again within 12 s", () => {
  let t = 0;
  const c = makeHeartbeatClock(() => t);
  c.failed("w");
  t = 11_999;
  assert.equal(c.due("w"), false);
  t = 12_000;
  assert.equal(c.due("w"), true);
  // three minutes of refusals (KEEPER_SILENCE) still leave room for many retries
  let tries = 0;
  for (t = 0; t < 3 * 60_000; t += 1_000) if (c.due("w")) (tries++, c.failed("w"));
  assert.ok(tries >= 14);
});

test("tokens are tracked separately", () => {
  let t = 0;
  const c = makeHeartbeatClock(() => t);
  c.sent("a");
  assert.equal(c.due("a"), false);
  assert.equal(c.due("b"), true);
});

test("ZC-H-02: an armed keeper-free route gets a heartbeat at once, whatever the clock says", async () => {
  const { heartbeatDue } = await import("./keeper.mjs");
  let t = 0;
  const c = makeHeartbeatClock(() => t);
  c.sent("w"); // next one in a minute
  assert.equal(heartbeatDue(c.due("w"), false), false);
  assert.equal(heartbeatDue(c.due("w"), true), true);
  t = 60_000;
  assert.equal(heartbeatDue(c.due("w"), false), true);
});

test("ZC-M-14, M-19: a heartbeat goes out when the signed price has moved 2% since the last one that landed", async () => {
  const { movedSince } = await import("./keeper.mjs");
  const p = (usd) => BigInt(Math.round(usd * 1e6)) * 10n ** 12n;
  // no heartbeat has landed yet: the clock sends the first one
  assert.equal(movedSince(undefined, p(50), 200), false);
  // small moves wait for the clock
  assert.equal(movedSince(p(50), p(49.5), 200), false);
  assert.equal(movedSince(p(50), p(50.9), 200), false);
  // 2% of the lower price, either way, and anything past it
  assert.equal(movedSince(p(50), p(51), 200), true);
  assert.equal(movedSince(p(51), p(50), 200), true);
  assert.equal(movedSince(p(50), p(48.6), 200), true);
  assert.equal(movedSince(p(50), p(49.02), 200), false);
  assert.equal(movedSince(p(50), p(49.01), 200), true);
  // the keeper keeps prices as decimal strings
  assert.equal(movedSince(p(50).toString(), p(48).toString(), 200), true);
  // 0 turns it off; a missing or zero price never counts as a move
  assert.equal(movedSince(p(50), p(40), 0), false);
  assert.equal(movedSince(p(50), 0n, 200), false);
  assert.equal(movedSince(0n, p(50), 200), false);
});
