// Full rollout rehearsal on a fork of Elysium (fix review of audit 3), in the order of the real one:
//   1. the Safe pauses the live Pool, Credit and OTC (pause-batch.js), and they are read: paused, holding nothing
//   2. three wrong deployments that the check must refuse (a constructor that writes more, another feed), undone
//      again; then the production deploy
//   3. production-check.js before the Safe accepts; then the check is tried on wrong sets, which it must refuse
//   4. the smoke test (undone again: it leaves funds in the new Pool)
//   5. the acceptance batch must refuse while an old contract is open; then the Safe's acceptance batch, run as the
//      Safe; production-check.js again, with ACCEPTED
//   6. the Safe (and only the Safe, and only through the timelock) runs the set: an instant action at once, a listing
//      after 24 hours; the old set is still paused
//   FORK_URL=<elysium rpc> PRODUCTION=1 OWNER=<the Safe> KEEPER=<hardhat #1> FEE_RECIPIENT=.. \
//     npx hardhat run scripts/prod-rehearsal.js --network hardhat
// deployments/production.json is put back as it was at the end (see prod-dryrun.js); the batch files it writes are
// the rehearsal's, with fork addresses, and are put back too: the real ones are written during the real rollout.
global.__EQ_NO_AUTORUN = true;
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const deploy = require("./deploy-production.js");
const smoke = require("./production-smoke.js");
const accept = require("./acceptance-batch.js");
const pauseOld = require("./pause-batch.js");
const check = require("./production-check.js");
const ownerBatch = require("./owner-batch.js");
const verify = require("./verify-production.js");
const dir = path.join(__dirname, "..", "deployments");
const file = path.join(dir, "production.json");
const kept = ["production.json", "safe-acceptance-batch.json", "safe-pause-batch.json", "safe-owner-batch.json"].map((n) => {
  const f = path.join(dir, n);
  return [f, fs.existsSync(f) ? fs.readFileSync(f) : null];
});
const restore = () => kept.forEach(([f, b]) => (b ? fs.writeFileSync(f, b) : fs.rmSync(f, { force: true })));
const snap = () => network.provider.send("evm_snapshot");
const back = (id) => network.provider.send("evm_revert", [id]);

/** The check must refuse a set that differs from the plan, also where only an event shows the difference. */
async function checkRefuses() {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const [deployer] = await ethers.getSigners();
  const pm = await ethers.getContractAt("PriceModule", d.priceModule, deployer);
  const credit = await ethers.getContractAt("EquatorCredit", d.credit, deployer);
  const pool = await ethers.getContractAt("EquatorPool", d.pool, deployer);
  const otc = await ethers.getContractAt("EquatorOTC", d.otc, deployer);
  const asSafe = async (to, data) => {
    await network.provider.send("hardhat_impersonateAccount", [d.owner]);
    await network.provider.send("hardhat_setBalance", [d.owner, "0x56BC75E2D63100000"]);
    await (await (await ethers.getSigner(d.owner)).sendTransaction({ to, data })).wait();
    await network.provider.send("hardhat_stopImpersonatingAccount", [d.owner]);
  };
  const tl = await ethers.getContractAt("OwnerTimelock", d.timelock, deployer);
  const DEAD = "0x000000000000000000000000000000000000dEaD";
  const via = async (c, fn, args = []) => (await tl.instant(c.target, c.interface.encodeFunctionData(fn, args))).wait();
  // before any wrong set: what the deployer can no longer do at once, although the Safe has not accepted yet
  for (const [what, c, fn, args] of [
    ["list a token on the OTC", otc, "setAllowedTokens", [[DEAD], true]],
    ["list a token in Credit", credit, "setAllowedTokens", [[DEAD], true]],
    ["give KNTQ a price", pm, "configureToken", [d.tokens.KNTQ, { enabled: true, keeper: true, decimals: 18, maxDeviationBps: 300, feed: "0x42b86EB78E7c7cCc78068Ebcc148328b59B71ba2", feedMaxAge: 22200 }]],
    ["add a Pool market", pool, "setMarket", [d.tokens.KNTQ, 7500, 8000, 7000, 8500, 750, 25000n * 10n ** 6n]],
    ["give KNTQ a Credit level", credit, "setThresholdToken", [d.tokens.KNTQ, 8000]],
    ["move the Pool to another owner", pool, "transferOwnership", [deployer.address]],
    ["change the Pool's rate curve", pool, "setCurve", [{ baseBps: 100, kinkRateBps: 800, maxRateBps: 5000, kinkUtilBps: 8000 }]],
    ["change the Pool's reserve", pool, "setReserve", [2000, 5000, deployer.address]],
    ["change the smallest Pool debt", pool, "setMinDebt", [1]],
    ["change Credit's fee", credit, "setFee", [100, deployer.address]],
    ["change Credit's interest fee", credit, "setInterestFee", [2000]],
    ["change the OTC fee", otc, "setFee", [100, deployer.address]],
    ["end WHYPE's price", pm, "disableToken", [d.tokens.WHYPE]],
  ]) {
    let refused = false;
    try { await c[fn].staticCall(...args); } catch { refused = true; }
    if (!refused) throw new Error(`the deployer can still ${what} directly`);
    refused = false;
    try { await tl.instant.staticCall(c.target, c.interface.encodeFunctionData(fn, args)); } catch (e) { refused = /NotInstant/.test(String(e.message) + String(e.data)) || (e.data ?? "").startsWith(tl.interface.getError("NotInstant").selector); }
    if (!refused) throw new Error(`the deployer can still ${what} at once through the timelock`);
    console.log(`the timelock refuses at once: ${what}`);
  }
  const cases = [
    ["a listing left scheduled in the timelock (no setting shows it, only the event)", async () => {
      await (await tl.schedule(otc.target, otc.interface.encodeFunctionData("setAllowedTokens", [[DEAD], true]))).wait();
    }, ["OwnerTimelock owner actions"]],
    ["one token delisted in Credit", async () => {
      await via(credit, "setAllowedTokens", [[d.tokens.MONTRA], false]);
    }, ["Credit allows MONTRA", "EquatorCredit owner actions", "OwnerTimelock owner actions"]],
    ["keeperMaxAge back at 30 s", async () => {
      await via(pm, "setKeeperMaxAge", [30]);
    }, ["keeperMaxAge (s)", "PriceModule owner actions", "OwnerTimelock owner actions"]],
    ["the price signer changed and set back (no setting shows it but the time of the change)", async () => {
      await via(pm, "setKeeperSigner", [deployer.address]);
      await via(pm, "setKeeperSigner", [d.keeper]);
    }, ["time of a keeper signer change since the deployment (0: none)", "PriceModule owner actions", "OwnerTimelock owner actions"]],
    ["the new OTC paused by the deployer", async () => {
      await via(otc, "pause");
    }, ["EquatorOTC not paused", "EquatorOTC owner actions", "OwnerTimelock owner actions"]],
    ["the old Pool open again", async () => {
      await asSafe(d.replaces.pool, new ethers.Interface(["function unpause()"]).encodeFunctionData("unpause"));
    }, [`old pool ${d.replaces.pool} paused`]],
  ];
  for (const [what, change, want] of cases) {
    const id = await snap();
    await change();
    const bad = await check({ quiet: true });
    await back(id);
    const missed = want.filter((w) => !bad.includes(w));
    if (missed.length) throw new Error(`the check did not catch "${what}": no ${missed.join(", ")} in [${bad.join(", ")}]`);
    console.log(`the check refuses: ${what} -> ${bad.join(", ")}`);
  }
  if ((await check({ quiet: true })).length) throw new Error("the check does not pass again after the wrong sets were undone");
}

/** From the review of plan version 4: the check must refuse a deployment whose constructor wrote something the
 *  deployed code does not show, and one that was given another feed. Each case is a whole deployment with the plan's
 *  deploy script, from the state before the real one, and is undone again. In A and B the deploy script is handed
 *  another creation code for one contract: functions as in the genuine one, the genuine metadata hash spliced in,
 *  and a constructor that writes more (contracts/test/rehearsal/WrongDeployments.sol). */
async function wrongDeployments() {
  const hre = require("hardhat");
  const real = hre.ethers.getContractFactory.bind(hre.ethers);
  let swaps = {};
  hre.ethers.getContractFactory = async (name, ...rest) => {
    if (!swaps[name]) return real(name, ...rest);
    const v = await hre.artifacts.readArtifact(swaps[name]);
    const g = await hre.artifacts.readArtifact(name);
    const [vt, gt] = [v.deployedBytecode.slice(-106), g.deployedBytecode.slice(-106)];
    if (v.bytecode.split(vt).length !== 2) throw new Error("the variant's metadata hash is not in its creation code exactly once");
    return new ethers.ContractFactory(g.abi, v.bytecode.split(vt).join(gt), (await ethers.getSigners())[0]);
  };
  const quiet = async (fn) => {
    const log = console.log;
    console.log = () => {};
    try { return await fn(); } finally { console.log = log; }
  };
  const cases = [
    ["a timelock whose constructor writes two more instant rules (configureToken, setMarket)", { OwnerTimelock: "WideTimelock" }, {}, ["OwnerTimelock creation code", "timelock instant list"], "OwnerTimelock"],
    ["an OTC whose constructor writes a claim of 1,000,000 USDC for the deployer", { EquatorOTC: "PlantedOTC" }, {}, ["EquatorOTC creation code"], "EquatorOTC"],
    ["FEED_HYPE names a feed of the deployer's", {}, { FEED_HYPE: async () => {
      const live = new ethers.Contract("0xC77ebe5af6Dc3f5183f26779aE25124393963Aa7", ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)"], ethers.provider);
      return (await (await real("MockFeed")).deploy(8, (await live.latestRoundData())[1])).target;
    } }, ["production.json names RedStone's WHYPE feed"], null],
  ];
  for (const [what, swap, env, want, same] of cases) {
    const id = await snap();
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const envWas = {};
    for (const [k, v] of Object.entries(env)) { envWas[k] = process.env[k]; process.env[k] = await v(); }
    swaps = swap;
    let bad, identical = "";
    try {
      await quiet(deploy);
      swaps = {};
      if (same) {
        const d = JSON.parse(fs.readFileSync(file, "utf8"));
        const a = { OwnerTimelock: d.timelock, EquatorOTC: d.otc }[same];
        const code = await ethers.provider.getCode(a);
        const g = await hre.artifacts.readArtifact(same);
        // immutables are filled in at deployment, so the genuine code is compared where the build has no placeholder
        const build = g.deployedBytecode.toLowerCase();
        let diff = 0;
        for (let i = 2; i < build.length; i += 2) if (build.slice(i, i + 2) !== code.slice(i, i + 2).toLowerCase() && build.slice(i, i + 2) !== "00") diff++;
        identical = code.length === build.length && diff === 0 ? "; its deployed code is the genuine contract's, byte for byte outside the immutables" : `; its deployed code differs in ${diff} bytes`;
        if (diff !== 0 || code.length !== build.length) throw new Error(`${what}: the wrong deployment's code is not the genuine one, so it proves nothing`);
      }
      bad = await check({ accepted: false, quiet: true });
    } finally {
      swaps = {};
      for (const k of Object.keys(env)) { if (envWas[k] === undefined) delete process.env[k]; else process.env[k] = envWas[k]; }
      if (before) fs.writeFileSync(file, before); else fs.rmSync(file, { force: true });
      await back(id);
    }
    const missed = want.filter((w) => !bad.includes(w));
    if (missed.length) throw new Error(`the check did not catch "${what}": no ${missed.join(", ")} in [${bad.join(", ")}]`);
    console.log(`the check refuses the deployment: ${what} -> ${bad.join(", ")}${identical}`);
  }
  hre.ethers.getContractFactory = real;
}

/** Somebody else's harmless call on a correct deployment must not fail the check (review of version 4). */
async function strangersCalls() {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const id = await snap();
  const WHALE = "0x97796d80b6a1db78632f7451196b04f307329eb6"; // as in production-smoke.js
  await network.provider.send("hardhat_impersonateAccount", [WHALE]);
  await network.provider.send("hardhat_setBalance", [WHALE, "0xde0b6b3a7640000"]);
  const whale = await ethers.getSigner(WHALE);
  const usdc = new ethers.Contract(d.tokens.USDC, ["function approve(address,uint256) returns (bool)"], whale);
  const pool = await ethers.getContractAt("EquatorPool", d.pool, whale);
  const pm = await ethers.getContractAt("PriceModule", d.priceModule, whale);
  await (await usdc.approve(d.pool, 1)).wait();
  await (await pool.deposit(1, WHALE)).wait();
  await network.provider.send("evm_increaseTime", [181]);
  await (await pm.armFallback(d.tokens.WHYPE)).wait();
  await network.provider.send("evm_increaseTime", [121]);
  await network.provider.send("evm_mine");
  const open = await pm.fallbackAllowed(d.tokens.WHYPE);
  const bad = await check({ accepted: false, quiet: true });
  await network.provider.send("hardhat_stopImpersonatingAccount", [WHALE]);
  await back(id);
  if (!open) throw new Error("route B was not open in the stranger's case, so it proves nothing");
  if (bad.length) throw new Error(`a stranger's deposit of 0.000001 USDC and armFallback fail the check: ${bad.join(", ")}`);
  console.log("the check still passes after a stranger deposited 0.000001 USDC in the new Pool and armed route B (open at the time of the check)");
}

/** The acceptance batch is not written while a contract of the replaced set is open. */
async function acceptRefuses() {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const id = await snap();
  await network.provider.send("hardhat_impersonateAccount", [d.owner]);
  await network.provider.send("hardhat_setBalance", [d.owner, "0x56BC75E2D63100000"]);
  const data = new ethers.Interface(["function unpause()"]).encodeFunctionData("unpause");
  await (await (await ethers.getSigner(d.owner)).sendTransaction({ to: d.replaces.otc, data })).wait();
  await network.provider.send("hardhat_stopImpersonatingAccount", [d.owner]);
  let said = "";
  try { await accept(); } catch (e) { said = e.message; }
  await back(id);
  if (!said.includes("is not paused")) throw new Error(`the acceptance batch was written with the old OTC open (${said || "no refusal"})`);
  console.log(`the acceptance batch refuses: ${said}`);
}

async function afterAcceptance() {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const [deployer] = await ethers.getSigners();
  const pool = await ethers.getContractAt("EquatorPool", d.pool);
  const pm = await ethers.getContractAt("PriceModule", d.priceModule);
  const otc = await ethers.getContractAt("EquatorOTC", d.otc);
  const tl = await ethers.getContractAt("OwnerTimelock", d.timelock);
  const lp = (on) => pool.interface.encodeFunctionData("setLiquidationsPaused", [d.tokens.WHYPE, on]);
  const list = otc.interface.encodeFunctionData("setAllowedTokens", [["0x000000000000000000000000000000000000dEaD"], true]);
  const fails = async (name, call) => {
    let ok = false;
    try { await (await call()).wait(); } catch { ok = true; }
    if (!ok) throw new Error(`${name} still works`);
  };
  // the deployer has no say any more, directly or through the timelock
  await fails("Pool.setLiquidationsPaused from the deployer", () => pool.connect(deployer).setLiquidationsPaused(d.tokens.WHYPE, true));
  await fails("PriceModule.setFeedOff from the deployer", () => pm.connect(deployer).setFeedOff(d.tokens.WHYPE, true));
  await fails("the timelock's instant path from the deployer", () => tl.connect(deployer).instant(d.pool, lp(true)));
  await fails("the timelock's schedule from the deployer", () => tl.connect(deployer).schedule(d.otc, list));
  await network.provider.send("hardhat_impersonateAccount", [d.owner]);
  const safe = await ethers.getSigner(d.owner);
  // the Safe has none directly either: its only way in is the timelock
  await fails("Pool.setLiquidationsPaused from the Safe directly", () => pool.connect(safe).setLiquidationsPaused(d.tokens.WHYPE, true));
  // through the timelock: an instant action at once
  await (await tl.connect(safe).instant(d.pool, lp(true))).wait();
  if (!(await pool.liquidationsPaused(d.tokens.WHYPE))) throw new Error("the Safe's instant call did nothing");
  await (await tl.connect(safe).instant(d.pool, lp(false))).wait();
  // a listing: refused at once, scheduled, refused one minute before the 24 hours, run after them
  await fails("a listing at once from the Safe", () => tl.connect(safe).instant(d.otc, list));
  const id = await snap();
  await (await tl.connect(safe).schedule(d.otc, list)).wait();
  const bad = await check({ accepted: true, quiet: true });
  if (!bad.includes("OwnerTimelock owner actions")) throw new Error("the check does not show a call scheduled by the Safe");
  await network.provider.send("evm_increaseTime", [24 * 3600 - 60]);
  await fails("a scheduled listing before the 24 hours", () => tl.connect(safe).execute(d.otc, list));
  await network.provider.send("evm_increaseTime", [120]);
  await (await tl.connect(safe).execute(d.otc, list)).wait();
  if (!(await otc.allowedToken("0x000000000000000000000000000000000000dEaD"))) throw new Error("the scheduled listing did not run");
  await back(id);
  // the owner's batch files (owner-batch.js), run as the Safe exactly as the Transaction Builder would send them
  {
    const id2 = await snap();
    const credit = await ethers.getContractAt("EquatorCredit", d.credit);
    const runBatch = async (env) => {
      const { batch } = await ownerBatch({ env });
      for (const t of batch.transactions) {
        if (t.to !== d.timelock || t.value !== "0") throw new Error("an owner batch names another target than the timelock");
        await (await safe.sendTransaction({ to: t.to, data: t.data })).wait();
      }
    };
    const refuses = async (name, env) => {
      let said = "";
      try { await ownerBatch({ env }); } catch (e) { said = e.message; }
      if (!said) throw new Error(`owner-batch.js wrote a file for: ${name}`);
    };
    await runBatch({ PRESET: "pause-all" });
    for (const c of [pool, credit, otc]) if (!(await c.paused())) throw new Error("the pause-all batch left a contract open");
    await runBatch({ PRESET: "unpause-all" });
    for (const c of [pool, credit, otc]) if (await c.paused()) throw new Error("the unpause-all batch left a contract paused");
    await runBatch({ MODE: "instant", CONTRACT: "PriceModule", FN: "setFeedOff", ARGS: JSON.stringify([d.tokens.WHYPE, true]) });
    if (!(await pm.feedOff(d.tokens.WHYPE))) throw new Error("the feed-off batch did nothing");
    const fee = { CONTRACT: "EquatorCredit", FN: "setInterestFee", ARGS: "[1500]" };
    await refuses("a fee change at once", { MODE: "instant", ...fee });
    await refuses("executing a call that is not scheduled", { MODE: "execute", ...fee });
    await runBatch({ MODE: "schedule", ...fee });
    await refuses("scheduling the same call twice", { MODE: "schedule", ...fee });
    await refuses("executing before the 24 hours", { MODE: "execute", ...fee });
    await network.provider.send("evm_increaseTime", [24 * 3600 + 1]);
    await network.provider.send("evm_mine");
    await runBatch({ MODE: "execute", ...fee });
    if (Number(await credit.interestFeeBps()) !== 1500) throw new Error("the scheduled fee change did not run");
    await runBatch({ MODE: "schedule", ...fee, ARGS: "[1200]" });
    await runBatch({ MODE: "cancel", ...fee, ARGS: "[1200]" });
    await refuses("cancelling a call that is not scheduled", { MODE: "cancel", ...fee, ARGS: "[1200]" });
    await back(id2);
    console.log("the owner's batch files work as the Safe: pause all, unpause all, feed off, a fee change scheduled, executed after 24 hours and cancelled; five wrong files refused");
  }
  await network.provider.send("hardhat_stopImpersonatingAccount", [d.owner]);
  // the files for publishing the source on the explorer are written (nothing is sent)
  await verify();
  fs.rmSync(path.join(dir, "verify"), { recursive: true, force: true });
  // the old set stays paused
  for (const a of [d.replaces?.credit, d.replaces?.pool, d.replaces?.otc].filter(Boolean)) {
    const c = new ethers.Contract(a, ["function paused() view returns (bool)"], ethers.provider);
    if (!(await c.paused())) throw new Error(`old contract ${a} is not paused`);
  }
  console.log("REHEARSAL OK: old set paused first and empty; deployed with the timelock as owner; checked; smoke-tested; the timelock accepted by the Safe; checked again; the deployer is out; a listing waits 24 hours");
}

const must = (bad, what) => { if (bad.length) throw new Error(`${what}: ${bad.join(", ")}`); };

(async () => {
  console.log("--- 1. the Safe pauses the live set");
  await pauseOld({ execute: true });
  console.log("--- 2a. three wrong deployments, each undone again");
  await wrongDeployments();
  console.log("--- 2. deploy");
  await deploy();
  console.log("--- 3. the check, before the Safe accepts");
  must(await check({ accepted: false }), "the check fails on a correct deployment");
  await checkRefuses();
  await strangersCalls();
  console.log("--- 4. smoke test");
  const id = await snap();
  await smoke();
  await back(id);
  console.log("--- 5. the Safe accepts; the check again");
  await acceptRefuses();
  await accept({ execute: true });
  must(await check({ accepted: true }), "the check fails after the acceptance");
  console.log("--- 6. who runs the set");
  await afterAcceptance();
})().then(restore, (e) => {
  restore();
  console.error(e);
  process.exit(1);
});
