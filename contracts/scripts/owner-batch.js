// Writes a Safe Transaction Builder file for one owner call through the OwnerTimelock (fix review of audit 3: the
// Safe owns the timelock, the timelock owns PriceModule, the Pool, Credit and the OTC). It reads the chain first
// and refuses a file that would only fail.
//
//   PRESET=pause-all   npx hardhat run scripts/owner-batch.js --network elysium     pause Pool, Credit and OTC at once
//   PRESET=unpause-all npx hardhat run scripts/owner-batch.js --network elysium
//   MODE=instant  CONTRACT=PriceModule   FN=setFeedOff      ARGS='["0x..",true]' npx hardhat run scripts/owner-batch.js --network elysium
//   MODE=schedule CONTRACT=EquatorCredit FN=setInterestFee  ARGS='[1500]'        ...   announce a call; it can run 24 hours later
//   MODE=execute  (same CONTRACT, FN, ARGS)                                        ...   run it, from 24 hours after the schedule
//   MODE=cancel   (same CONTRACT, FN, ARGS)                                        ...   withdraw it
//
// The file is deployments/safe-owner-batch.json: drag it into the Safe's Transaction Builder. Every transaction in
// it is to the timelock, with value 0. instant: refused unless the timelock's list lets this exact call through at
// once. schedule: refused for a call that is already scheduled. execute: refused before the 24 hours or after the
// 14 days. cancel: refused for a call that is not scheduled.
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const TL_ABI = [
  "function instant(address target, bytes data)", "function schedule(address target, bytes data)", "function execute(address target, bytes data)", "function cancel(bytes32 id)",
  "function isInstant(address target, bytes data) view returns (bool)", "function readyAt(bytes32 id) view returns (uint256)", "function owner() view returns (address)",
  "function DELAY() view returns (uint64)", "function GRACE() view returns (uint64)",
];

async function main({ env = process.env } = {}) {
  const dir = path.join(__dirname, "..", "deployments");
  const d = JSON.parse(fs.readFileSync(path.join(dir, "production.json"), "utf8"));
  if (!d.timelock) throw new Error("production.json names no timelock");
  const tl = new ethers.Contract(d.timelock, TL_ABI, ethers.provider);
  const safe = ethers.getAddress(await tl.owner());
  const addr = { PriceModule: d.priceModule, EquatorPool: d.pool, EquatorCredit: d.credit, EquatorOTC: d.otc };
  const calls = [];
  if (env.PRESET === "pause-all" || env.PRESET === "unpause-all") {
    for (const n of ["EquatorPool", "EquatorCredit", "EquatorOTC"]) calls.push({ mode: "instant", contract: n, fn: env.PRESET === "pause-all" ? "pause" : "unpause", args: [] });
  } else {
    if (!env.MODE || !env.CONTRACT || !env.FN) throw new Error("give PRESET=pause-all | unpause-all, or MODE, CONTRACT, FN and ARGS (see the top of this file)");
    calls.push({ mode: env.MODE, contract: env.CONTRACT, fn: env.FN, args: JSON.parse(env.ARGS || "[]") });
  }
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  const iso = (s) => new Date(Number(s) * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const txs = [], lines = [];
  for (const c of calls) {
    const target = addr[c.contract];
    if (!target) throw new Error(`unknown contract ${c.contract}: one of ${Object.keys(addr).join(", ")}`);
    const data = (await ethers.getContractFactory(c.contract)).interface.encodeFunctionData(c.fn, c.args);
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes"], [target, data]));
    const ready = Number(await tl.readyAt(id));
    const what = `${c.contract}.${c.fn}(${c.args.map((a) => JSON.stringify(a)).join(", ")})`;
    let call;
    if (c.mode === "instant") {
      if (!(await tl.isInstant(target, data))) throw new Error(`${what} is not on the timelock's instant list: it waits 24 hours. Use MODE=schedule, and MODE=execute a day later.`);
      call = tl.interface.encodeFunctionData("instant", [target, data]);
      lines.push(`at once: ${what}`);
    } else if (c.mode === "schedule") {
      if (await tl.isInstant(target, data)) console.log(`NOTE: ${what} is on the instant list. MODE=instant sends it at once; scheduling it works too and makes it wait.`);
      if (ready) throw new Error(`${what} is already scheduled; it can run from ${iso(ready)}`);
      call = tl.interface.encodeFunctionData("schedule", [target, data]);
      lines.push(`schedule: ${what}. It can run 24 hours after this is executed (about ${iso(now + Number(await tl.DELAY()))} if executed now), for 14 days. The watcher alerts on it.`);
    } else if (c.mode === "execute") {
      if (!ready) throw new Error(`${what} is not scheduled`);
      if (now < ready) throw new Error(`${what} can run from ${iso(ready)}, not yet`);
      if (now > ready + Number(await tl.GRACE())) throw new Error(`${what} expired ${iso(ready + Number(await tl.GRACE()))}: schedule it again`);
      call = tl.interface.encodeFunctionData("execute", [target, data]);
      lines.push(`execute the scheduled call: ${what}`);
    } else if (c.mode === "cancel") {
      if (!ready) throw new Error(`${what} is not scheduled`);
      call = tl.interface.encodeFunctionData("cancel", [id]);
      lines.push(`cancel the scheduled call: ${what}`);
    } else throw new Error(`MODE is ${c.mode}: one of instant, schedule, execute, cancel`);
    txs.push({ to: d.timelock, value: "0", data: call, contractMethod: null, contractInputsValues: null });
  }
  const batch = {
    version: "1.0", chainId: "99901", createdAt: Date.now(),
    meta: { name: "Equator: owner call through the timelock", description: lines.join("; "), txBuilderVersion: "1.16.5", createdFromSafeAddress: safe, createdFromOwnerAddress: "" },
    transactions: txs,
  };
  const file = path.join(dir, "safe-owner-batch.json");
  fs.writeFileSync(file, JSON.stringify(batch, null, 2) + "\n");
  for (const l of lines) console.log(l);
  console.log(`wrote ${file}: ${txs.length} transaction${txs.length === 1 ? "" : "s"} to the timelock ${d.timelock}, for the Safe ${safe}`);
  return { batch, safe, timelock: d.timelock };
}

module.exports = main;
if (require.main === module) main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
