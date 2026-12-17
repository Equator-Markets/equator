// The owner's page (/own): which contracts it lists, and for which wallet. Kept apart from the wrapper so it can
// be tested without a chain or a running service. The page itself is own.html. (ethers is used only to encode
// calldata: nothing here reads a chain.)

import { ethers } from "ethers";

export const isAddr = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const same = (a, b) => isAddr(a) && isAddr(b) && a.toLowerCase() === b.toLowerCase();
const set = (v) => v !== undefined && v !== null && v !== "";

/**
 * The Credit and Pool this service runs on (`pool` is null for a service without one), or the reason (`why`) it
 * runs on none yet.
 *
 * Not the set production.json names. That file is what the repository last recorded: in a fresh container after a
 * redeploy it still names the old contracts, which the owner already owns. The page then showed three ticks and
 * "All three contracts are yours" while the new PriceModule stayed with the deploy key.
 *
 *   deployment  what the wrapper runs on (status.deployment): the set it just deployed, or the settings' addresses
 *   env         PROD_CREDIT, PROD_POOL
 *   file        deployments/production.json, or null
 */
export function runningSet({ env = {}, deployment = null, file = null } = {}) {
  const pair = (credit, pool) => ({ credit, pool: isAddr(pool) ? pool : null });
  if (isAddr(deployment?.credit)) return pair(deployment.credit, deployment.pool);
  if (env.PROD_CREDIT === "new" || env.PROD_POOL === "new")
    return { why: 'This service is set to deploy new contracts (PROD_CREDIT or PROD_POOL is "new") and runs on none yet. If the deploy is still running, wait for it. If it has finished, set PROD_CREDIT, PROD_POOL and PROD_FROM_BLOCK to the new contracts and open this page again.' };
  for (const k of ["PROD_CREDIT", "PROD_POOL"]) if (set(env[k]) && !isAddr(env[k])) return { why: `${k} is ${JSON.stringify(env[k])}, which is not an address.` };
  if (isAddr(env.PROD_CREDIT)) return pair(env.PROD_CREDIT, env.PROD_POOL);
  // a pool alone is half a deployment: the file must not fill the gap with another set's Credit
  if (isAddr(env.PROD_POOL)) return { why: "PROD_POOL is set and PROD_CREDIT is not. Set both, to the same deployment." };
  if (isAddr(file?.credit)) return pair(file.credit, file.pool);
  return { why: "No production deployment is known to this service: PROD_CREDIT is not set, and there is no deployments/production.json." };
}

/**
 * Contracts earlier deployments left behind, for the page's Pause button, and what could not be read. Each is
 * { name, address, pause }. `pause` is false for a price contract: it has no pause, and the page only accepts it.
 *
 * Only what is on record as replaced, and never "whatever the file names that is not running": a service pointed
 * at a rehearsal would then offer the real contracts for pausing.
 *
 *   file.replaces       the set this one replaced (deploy-production.js writes it)
 *   file.replacedPools  pools that a pool-only redeploy replaced (deploy-pool-only.js)
 *   file.earlier        everything older, which each deploy carries forward: [{ kind, address }]
 *   env.PROD_OLD        more addresses, comma separated
 */
export function oldContracts({ env = {}, file = null, running = {} } = {}) {
  const mine = [running.credit, running.pool, running.priceModule];
  const old = [];
  const problems = [];
  const list = (v) => (Array.isArray(v) ? v : []);
  const add = (name, a, pause = true) => {
    if (!isAddr(a) || mine.some((m) => same(m, a)) || old.some((o) => same(o.address, a))) return;
    old.push({ name, address: a, pause });
  };
  add("Old Credit", file?.replaces?.credit);
  add("Old Pool", file?.replaces?.pool);
  add("Old OTC", file?.replaces?.otc);
  add("Old PriceModule", file?.replaces?.priceModule, false);
  for (const a of list(file?.replacedPools)) add("Earlier Pool", a);
  for (const e of list(file?.earlier)) add(`Earlier ${["Credit", "Pool", "PriceModule"].includes(e?.kind) ? e.kind : "contract"}`, e?.address, e?.kind !== "PriceModule");
  for (const a of String(env.PROD_OLD ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (isAddr(a)) add("Old contract", a);
    else problems.push(`PROD_OLD has ${JSON.stringify(a)}, which is not an address.`);
  }
  return { old, problems };
}

/** The wallet the page asks for: OWNER in the settings, else the owner the last deploy handed the contracts to. */
export function expectedOwner({ env = {}, file = null } = {}) {
  if (isAddr(env.OWNER)) return env.OWNER;
  if (isAddr(file?.pendingOwner)) return file.pendingOwner;
  return null;
}

/** The page with its data in it. Nothing in the data may end the script element it sits in. */
export function renderOwn(template, page) {
  return template.replace("__PAGE__", () => JSON.stringify(page).replace(/</g, "\\u003c"));
}

const TL_IFACE = new ethers.Interface(["function instant(address target, bytes data)"]);
const TARGET_IFACE = new ethers.Interface([
  "function pause()",
  "function unpause()",
  "function setLiquidationsPaused(address coll, bool paused_)",
  "function setFeedOff(address token, bool on)",
  "function setRouteB(address token, bool on)",
  "function setKeeperAlone(address token, bool on)",
]);

/**
 * The owner's instant calls after the fix review of audit 3, when the OwnerTimelock owns the four contracts: the
 * stops, and their way back. Each is one call to the timelock, `instant(target, data)`, given as { name, what, to,
 * data } for the Safe's Transaction Builder (to: the timelock, value 0, the data as custom data). The page lists
 * them and sends none of them. Everything that waits 24 hours (schedule, execute, cancel) is written by
 * contracts/scripts/owner-batch.js, which reads the chain first.
 *
 *   set     { priceModule, pool, credit, otc }
 *   tokens  { SYMBOL: address }: the collateral tokens that have a price (WHYPE)
 */
export function timelockCalls({ timelock, set = {}, tokens = {} } = {}) {
  if (!isAddr(timelock)) return [];
  const out = [];
  const add = (name, target, fn, args) => {
    if (!isAddr(target)) return;
    const inner = TARGET_IFACE.encodeFunctionData(fn, args);
    out.push({ name, what: `instant(${target}, ${fn}(${args.join(", ")}))`, to: timelock, data: TL_IFACE.encodeFunctionData("instant", [target, inner]) });
  };
  for (const [n, a] of [["Pool", set.pool], ["Credit", set.credit], ["OTC", set.otc]]) add(`Pause the ${n}`, a, "pause", []);
  for (const [n, a] of [["Pool", set.pool], ["Credit", set.credit], ["OTC", set.otc]]) add(`Unpause the ${n}`, a, "unpause", []);
  for (const [sym, t] of Object.entries(tokens)) {
    if (!isAddr(t)) continue;
    add(`${sym}: pause Pool liquidations`, set.pool, "setLiquidationsPaused", [t, true]);
    add(`${sym}: resume Pool liquidations`, set.pool, "setLiquidationsPaused", [t, false]);
    add(`${sym}: feed off (ignore RedStone, price by the keeper alone)`, set.priceModule, "setFeedOff", [t, true]);
    add(`${sym}: feed on again`, set.priceModule, "setFeedOff", [t, false]);
    add(`${sym}: route B off`, set.priceModule, "setRouteB", [t, false]);
    add(`${sym}: route B on`, set.priceModule, "setRouteB", [t, true]);
    add(`${sym}: "K alone" off`, set.priceModule, "setKeeperAlone", [t, false]);
    add(`${sym}: "K alone" on`, set.priceModule, "setKeeperAlone", [t, true]);
  }
  return out;
}
