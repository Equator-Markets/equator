// What the owner's page lists. Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import { runningSet, oldContracts, expectedOwner, renderOwn } from "./own.mjs";

const A = (n) => "0x" + String(n).repeat(40).slice(0, 40);
const OLD = { credit: A(1), pool: A(2), priceModule: A(3), pendingOwner: A(9) };
const NEW = { credit: A(4), pool: A(5), priceModule: A(6), pendingOwner: A(9), replaces: { credit: OLD.credit, pool: OLD.pool, priceModule: OLD.priceModule } };

test("a service that just deployed lists the set it deployed, whatever the settings still say", () => {
  // PROD_CREDIT is still "new" and PROD_POOL still names the old pool: that pool was listed, already owned
  assert.deepEqual(runningSet({ env: { PROD_CREDIT: "new", PROD_POOL: OLD.pool }, deployment: NEW, file: NEW }), { credit: NEW.credit, pool: NEW.pool });
});

test("after a redeploy a fresh container lists the settings' contracts, not the file's", () => {
  // the repository's production.json still names the old set here
  const env = { PROD_CREDIT: NEW.credit, PROD_POOL: NEW.pool };
  assert.deepEqual(runningSet({ env, deployment: null, file: OLD }), { credit: NEW.credit, pool: NEW.pool });
  assert.deepEqual(runningSet({ env, deployment: { credit: NEW.credit, pool: NEW.pool }, file: OLD }), { credit: NEW.credit, pool: NEW.pool });
});

test("set to deploy and nothing deployed yet: no set, and never the file's old one", () => {
  for (const env of [{ PROD_CREDIT: "new" }, { PROD_CREDIT: "new", PROD_POOL: OLD.pool }, { PROD_CREDIT: OLD.credit, PROD_POOL: "new" }]) {
    const r = runningSet({ env, deployment: null, file: OLD });
    assert.equal(r.credit, undefined);
    assert.match(r.why, /set to deploy new contracts/);
  }
});

test("a setting that is not an address is said, not skipped", () => {
  assert.match(runningSet({ env: { PROD_CREDIT: NEW.credit.slice(0, 41), PROD_POOL: NEW.pool }, file: OLD }).why, /PROD_CREDIT is .* not an address/);
  assert.match(runningSet({ env: { PROD_CREDIT: NEW.credit, PROD_POOL: "0xnope" }, file: OLD }).why, /PROD_POOL is .* not an address/);
});

test("a pool alone is half a deployment: the file does not lend its Credit", () => {
  assert.match(runningSet({ env: { PROD_POOL: NEW.pool }, file: OLD }).why, /PROD_POOL is set and PROD_CREDIT is not/);
});

test("a Credit without a pool is a set of its own", () => {
  assert.deepEqual(runningSet({ env: { PROD_CREDIT: NEW.credit }, file: OLD }), { credit: NEW.credit, pool: null });
  assert.deepEqual(runningSet({ env: {}, deployment: { credit: NEW.credit, pool: "" }, file: OLD }), { credit: NEW.credit, pool: null });
});

test("with no settings the file's set is the one", () => {
  assert.deepEqual(runningSet({ env: {}, file: OLD }), { credit: OLD.credit, pool: OLD.pool });
  assert.match(runningSet({ env: {}, file: null }).why, /No production deployment/);
  assert.match(runningSet().why, /No production deployment/);
});

test("old contracts are the ones on record as replaced, and never the running ones", () => {
  const running = { credit: NEW.credit, pool: NEW.pool, priceModule: NEW.priceModule };
  assert.deepEqual(oldContracts({ file: NEW, running }).old, [
    { name: "Old Credit", address: OLD.credit, pause: true },
    { name: "Old Pool", address: OLD.pool, pause: true },
    { name: "Old PriceModule", address: OLD.priceModule, pause: false }, // it has no pause: the page only accepts it
  ]);
  // a stale file names the old set as the current one: nothing is on record as replaced, so nothing is offered
  assert.deepEqual(oldContracts({ file: OLD, running }).old, []);
  // a file whose "replaced" set is the one running (a service pointed back at the old contracts): not offered
  assert.deepEqual(oldContracts({ file: NEW, running: { credit: OLD.credit, pool: OLD.pool, priceModule: OLD.priceModule } }).old, []);
  assert.deepEqual(oldContracts().old, []);
});

test("a pool redeployed on the same PriceModule: the price contract in use is never listed as old", () => {
  const file = { ...NEW, replaces: { credit: OLD.credit, pool: OLD.pool, priceModule: NEW.priceModule } };
  assert.deepEqual(oldContracts({ file, running: { credit: NEW.credit, pool: NEW.pool, priceModule: NEW.priceModule } }).old.map((o) => o.name), ["Old Credit", "Old Pool"]);
});

test("the record as it is on Elysium today: the first set, and the two pools replaced since (the audit's P10)", () => {
  // the shape of contracts/deployments/production.json on 3 December 2026, with short addresses
  const live = { credit: A("a"), pool: A("b"), priceModule: A("c"), replaces: { credit: A(1), pool: A(2), priceModule: A(3) }, replacedPools: [A(4), A(5)] };
  assert.deepEqual(oldContracts({ file: live, running: { credit: live.credit, pool: live.pool, priceModule: live.priceModule } }).old, [
    { name: "Old Credit", address: A(1), pause: true },
    { name: "Old Pool", address: A(2), pause: true },
    { name: "Old PriceModule", address: A(3), pause: false },
    { name: "Earlier Pool", address: A(4), pause: true },
    { name: "Earlier Pool", address: A(5), pause: true },
  ]);
});

test("after the next deploy the older ones are still listed, from what the deploy carried forward", () => {
  const next = {
    credit: A("d"), pool: A("e"), priceModule: A("f"),
    replaces: { credit: A("a"), pool: A("b"), priceModule: A("c") },
    earlier: [{ kind: "Credit", address: A(1) }, { kind: "Pool", address: A(2) }, { kind: "PriceModule", address: A(3) }, { kind: "Pool", address: A(4) }, { kind: "Pool", address: A(5) }, { address: A(6) }, { kind: "Pool", address: "0x12" }, null, { kind: "Pool", address: A(2) }],
  };
  assert.deepEqual(oldContracts({ file: next, running: { credit: next.credit, pool: next.pool, priceModule: next.priceModule } }).old, [
    { name: "Old Credit", address: A("a"), pause: true },
    { name: "Old Pool", address: A("b"), pause: true },
    { name: "Old PriceModule", address: A("c"), pause: false },
    { name: "Earlier Credit", address: A(1), pause: true },
    { name: "Earlier Pool", address: A(2), pause: true },
    { name: "Earlier PriceModule", address: A(3), pause: false },
    { name: "Earlier Pool", address: A(4), pause: true },
    { name: "Earlier Pool", address: A(5), pause: true },
    { name: "Earlier contract", address: A(6), pause: true }, // no kind on record: taken for one that can be paused
  ]);
  // a record written by hand with the wrong shapes is read as far as it goes, and never throws
  assert.deepEqual(oldContracts({ file: { ...next, earlier: "0x", replacedPools: { 0: A(4) } }, running: {} }).old.length, 3);
});

test("PROD_OLD adds contracts, once each, and says what it cannot read", () => {
  const running = { credit: NEW.credit, pool: NEW.pool, priceModule: NEW.priceModule };
  const r = oldContracts({ env: { PROD_OLD: ` ${A(7)}, ${OLD.pool.toUpperCase().replace("0X", "0x")} ,0x12,, ${NEW.pool}` }, file: NEW, running });
  assert.deepEqual(r.old, [
    { name: "Old Credit", address: OLD.credit, pause: true },
    { name: "Old Pool", address: OLD.pool, pause: true },
    { name: "Old PriceModule", address: OLD.priceModule, pause: false },
    { name: "Old contract", address: A(7), pause: true },
  ]);
  assert.deepEqual(r.problems, ['PROD_OLD has "0x12", which is not an address.']);
});

test("the owner is OWNER, else the owner the last deploy named", () => {
  assert.equal(expectedOwner({ env: { OWNER: A(8) }, file: OLD }), A(8));
  assert.equal(expectedOwner({ env: { OWNER: "0x12" }, file: OLD }), OLD.pendingOwner);
  assert.equal(expectedOwner({ env: {}, file: OLD }), OLD.pendingOwner);
  assert.equal(expectedOwner({ env: {}, file: null }), null);
});

test("the page's data cannot end its script element or be read as a replacement pattern", () => {
  const html = renderOwn("<script>const PAGE = __PAGE__;</script>", { problems: ['PROD_OLD has "</script><b>$&$1", which is not an address.'] });
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.ok(html.includes("$&$1"));
  const data = JSON.parse(html.slice(html.indexOf("= ") + 2, html.lastIndexOf(";")));
  assert.equal(data.problems[0], 'PROD_OLD has "</script><b>$&$1", which is not an address.');
});
