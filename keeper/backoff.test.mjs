// The backoff that spaces out refused sends, and the short one used to clear stale bonus clocks. Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { makeBackoff } from "./keeper.mjs";

test("default backoff waits 30s, doubling up to 5 minutes", () => {
  let t = 0;
  const b = makeBackoff(() => t);
  b.refused("k", 8000n);
  assert.equal(b.skip("k", 8000n), true);
  t = 30_000;
  assert.equal(b.skip("k", 8000n), false);
  for (let i = 0; i < 10; i++) b.refused("k", 8000n);
  t += 299_999;
  assert.equal(b.skip("k", 8000n), true);
  t += 1;
  assert.equal(b.skip("k", 8000n), false);
});

test("the clearing backoff retries within seconds and never waits past 30s", () => {
  let t = 0;
  const b = makeBackoff(() => t, 8_000, 30_000);
  b.refused("k");
  t = 7_999;
  assert.equal(b.skip("k"), true);
  t = 8_000;
  assert.equal(b.skip("k"), false);
  for (let i = 0; i < 10; i++) b.refused("k");
  t += 30_000;
  assert.equal(b.skip("k"), false);
});

test("a cleared key is never skipped", () => {
  const b = makeBackoff(() => 0, 8_000, 30_000);
  b.refused("k");
  b.clear("k");
  assert.equal(b.skip("k"), false);
});
