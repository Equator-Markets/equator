// Start-up reads fail closed (audit L-27): retried, then thrown so the keeper exits. Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { readRetrying } from "./keeper.mjs";

test("a read that fails once is tried again and its answer used", async () => {
  let n = 0;
  const v = await readRetrying(async () => {
    if (n++ === 0) throw new Error("request timed out");
    return true;
  }, "pegged(USDC)", { waitMs: 1 });
  assert.equal(v, true);
  assert.equal(n, 2);
});

test("a read that keeps failing throws: never a guessed false", async () => {
  let n = 0;
  await assert.rejects(readRetrying(async () => { n++; throw new Error("502"); }, "pegged(USDC)", { tries: 3, waitMs: 1 }), /pegged\(USDC\) failed 3 times/);
  assert.equal(n, 3);
});
