// Pegged tokens (USDC) are never sent or served with a keeper price: see txPrice in keeper.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { txPrice, publicPrices, NONE } from "./keeper.mjs";
test("pegged tokens are sent and served without a keeper price", () => {
  const sp = { price: "1000000000000000000", timestamp: 1765200000, signature: "0xab", usd: "1" };
  assert.deepEqual(txPrice(sp, true), NONE);
  assert.deepEqual(txPrice(undefined, false), NONE);
  assert.deepEqual(txPrice(sp, false), { price: sp.price, timestamp: sp.timestamp, signature: sp.signature });
  const served = publicPrices({ "0xUSDC": sp, "0xWHYPE": sp }, (a) => a === "0xUSDC");
  assert.deepEqual(Object.keys(served), ["0xWHYPE"]);
});
