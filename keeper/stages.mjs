// The wrapper's stages (status.stage in testnet-run.mjs), and which of them /health may call healthy while no keeper
// answers yet.

/**
 * Stages in which the wrapper is still getting to a running keeper by itself: a deploy, its rehearsal, a first boot
 * waiting for its gas. Without a keeper, every other stage needs a person: a missing setting, a deploy number that
 * does not match, a rehearsal that failed.
 *
 * This used to be a pattern over the stage's text, and "deploy" in it matched "DEPLOYER_PK" in "waiting for env
 * vars: DEPLOYER_PK", "not deploying" and "nothing was deployed". All three were reported healthy with no keeper
 * running.
 */
export const WORKING = new Set([
  "waiting for testnet HYPE",
  "funding borrower and keeper",
  "deploying",
  "deploying lending suite",
  "keeper + scenario",
  "production dry run on a mainnet fork",
  "waiting for deployer gas",
  "deploying to mainnet",
  "redeploying the pool",
]);

export const isWorking = (stage) => WORKING.has(stage);

/**
 * On Elysium mainnet (audit N-02) only the production deploy's own stages count. The rehearsal's ("waiting for testnet
 * HYPE", "deploying", "keeper + scenario", ...) mean a rehearsal set is being deployed while the live contracts have
 * no keeper, so they are never healthy there.
 */
export const WORKING_ON_MAINNET = new Set(["production dry run on a mainnet fork", "waiting for deployer gas", "deploying to mainnet", "redeploying the pool"]);

export const isWorkingOnMainnet = (stage) => WORKING_ON_MAINNET.has(stage);
