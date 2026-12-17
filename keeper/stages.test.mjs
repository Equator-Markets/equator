// Which wrapper stages /health may call healthy while no keeper answers. Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { WORKING, isWorking, WORKING_ON_MAINNET, isWorkingOnMainnet } from "./stages.mjs";

const source = fs.readFileSync(fileURLToPath(new URL("./testnet-run.mjs", import.meta.url)), "utf8");
// every stage the wrapper sets: plain strings whole, templates up to their first ${…}
const stages = [...source.matchAll(/status\.stage = (?:"([^"]*)"|`([^`$]*))/g)].map((m) => m[1] ?? m[2]);

test("the wrapper's stages are found", () => {
  assert.ok(stages.length >= 20, `only ${stages.length} stages found: has the way they are set changed?`);
  assert.ok(stages.includes("keeper"));
});

test("every stage called working is one the wrapper really sets", () => {
  for (const s of WORKING) assert.ok(stages.includes(s), `"${s}" is not set anywhere in testnet-run.mjs`);
});

test("stages that need a person are not healthy without a keeper", () => {
  const needPerson = [
    "waiting for env vars: DEPLOYER_PK, KEEPER_PK, OWNER, FEE_RECIPIENT", // the audit's K5: "DEPLOYER_PK" matched "deploy"
    "waiting for env vars: KEEPER_PK (0x and 64 hex characters)",
    "deployer nonce is 29, not PROD_DEPLOY_NONCE=5: not deploying. Set PROD_CREDIT, PROD_POOL and PROD_FROM_BLOCK to run the keeper.",
    "deployer nonce is 29, not PROD_DEPLOY_NONCE=5: not redeploying the pool. Set PROD_POOL to the pool address.",
    "production dry run failed: nothing was deployed. See the log, fix it and restart; or set PROD_CREDIT and PROD_POOL to addresses to run the keeper only.",
    "set NETWORK=elysium for the production suite",
    "failed",
    "starting",
    "keeper", // the keeper should be answering: when it is not, that is the problem
    "refusing: the RPC is Elysium mainnet (chain 99901) and SUITE is not production.",
  ];
  for (const s of needPerson) assert.equal(isWorking(s), false, s);
  // and the wrapper sets each of these (by its fixed beginning), so the list above is about real stages
  for (const head of ["waiting for env vars: ", "deployer nonce is ", "production dry run failed: nothing was deployed.", "set NETWORK=elysium for the production suite", "failed", "keeper"])
    assert.ok(stages.some((s) => s.startsWith(head)), `no stage begins "${head}"`);
});

test("a deploy on its way is healthy", () => {
  for (const s of ["production dry run on a mainnet fork", "waiting for deployer gas", "deploying to mainnet", "redeploying the pool"]) assert.equal(isWorking(s), true, s);
});

test("every stage the wrapper sets is either working, or known to need a person or a running keeper", () => {
  const other = ["refusing: ", "keeper", "failed", "set NETWORK=elysium for the production suite", "waiting for env vars: ", "deployer nonce is ", "production dry run failed: nothing was deployed. See the log, fix it and restart; or set PROD_CREDIT and PROD_POOL to addresses to run the keeper only."];
  for (const s of stages) assert.ok(WORKING.has(s) || other.includes(s) || s.startsWith("refusing: "), `"${s}" is a new stage: say in stages.mjs whether /health may call it healthy without a keeper`);
});

test("on mainnet only the production deploy's stages are healthy without a keeper (audit N-02)", () => {
  for (const s of ["waiting for testnet HYPE", "funding borrower and keeper", "deploying", "deploying lending suite", "keeper + scenario"]) assert.equal(isWorkingOnMainnet(s), false, s);
  for (const s of WORKING_ON_MAINNET) assert.ok(WORKING.has(s) && stages.includes(s), s);
});

test("every stage that needs a person on mainnet stops the service there", () => {
  // each assignment of such a stage is followed by refuse(), which exits on mainnet
  const sets = [...source.matchAll(/status\.stage = (?:"([^"]*)"|`([^`]*)`);\s*\n\s*(.*)/g)];
  for (const m of sets) {
    const stage = m[1] ?? m[2];
    if (WORKING.has(stage) || stage === "keeper" || stage === "failed" || stage.startsWith("waiting for env vars: ${missing")) continue;
    if (/^(refusing: |waiting for env vars|deployer nonce is |production dry run failed|set NETWORK=elysium)/.test(stage)) assert.match(m[3], /return refuse\(\)/, stage);
  }
});
