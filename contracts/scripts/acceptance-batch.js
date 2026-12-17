// The Safe's acceptance batch for a production deploy (audit 3, fix plan v7, step 16).
//
//   npx hardhat run scripts/acceptance-batch.js --network elysium     writes deployments/safe-acceptance-batch.json
//   (in prod-rehearsal.js, on a fork)                                 also runs each call as the Safe and checks it
//
// The file is in the Transaction Builder's format: in the Safe app, Apps -> Transaction Builder -> drag the file in ->
// Create batch -> 3 of the 4 owners sign -> Execute. It holds one call: acceptOwnership() on the OwnerTimelock that
// deployments/production.json lists. Before writing it, the timelock must name the Safe as its pending owner and
// own the four contracts already, so a batch for the wrong set can't be made, and the Pool, Credit and OTC of the replaced set must be paused already
// (pause-batch.js, the Safe's first transaction of a rollout): the new set is not accepted while the old one still
// takes positions that the keeper is about to stop pricing.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const ABI = ["function owner() view returns (address)", "function pendingOwner() view returns (address)", "function acceptOwnership()"];

async function main({ execute = false } = {}) {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "production.json"), "utf8"));
  const safe = ethers.getAddress(d.owner);
  if (!d.timelock) throw new Error("no timelock in production.json");
  // the Safe accepts one contract, the timelock; the timelock must already own the four
  const set = [["OwnerTimelock", d.timelock]];
  for (const [name, a] of [["PriceModule", d.priceModule], ["EquatorCredit", d.credit], ["EquatorPool", d.pool], ["EquatorOTC", d.otc]]) {
    const c = new ethers.Contract(a, ABI, ethers.provider);
    const [o, p] = await Promise.all([c.owner(), c.pendingOwner()]);
    if (o !== ethers.getAddress(d.timelock) || p !== ethers.ZeroAddress) throw new Error(`${name} ${a}: owner ${o}, pending ${p}: not the timelock's ${d.timelock}`);
  }
  const iface = new ethers.Interface(ABI);
  for (const [name, a] of set) {
    const c = new ethers.Contract(a, ABI, ethers.provider);
    const pending = await c.pendingOwner();
    if (pending !== safe) throw new Error(`${name} ${a}: pending owner is ${pending}, not the Safe ${safe}`);
  }
  for (const k of ["pool", "credit", "otc"]) {
    const a = d.replaces?.[k];
    if (!a) continue;
    const paused = await new ethers.Contract(a, ["function paused() view returns (bool)"], ethers.provider).paused();
    if (!paused) throw new Error(`the replaced ${k} ${a} is not paused: run pause-batch.js first (OLD_SET=replaces)`);
  }
  const batch = {
    version: "1.0",
    chainId: "99901",
    createdAt: Date.now(),
    meta: {
      name: "Equator: accept ownership of the timelock that owns the contracts",
      description: `acceptOwnership() on ${set.map(([n, a]) => `${n} ${a}`).join(", ")}`,
      txBuilderVersion: "1.16.5",
      createdFromSafeAddress: safe,
      createdFromOwnerAddress: "",
    },
    transactions: set.map(([, a]) => ({ to: a, value: "0", data: iface.encodeFunctionData("acceptOwnership"), contractMethod: null, contractInputsValues: null })),
  };
  const file = path.join(__dirname, "..", "deployments", "safe-acceptance-batch.json");
  fs.writeFileSync(file, JSON.stringify(batch, null, 2) + "\n");
  console.log("wrote", file);

  if (!execute) return batch;
  if (network.name !== "hardhat") throw new Error("the batch runs as the Safe only on a fork");
  // on the fork: each call from the Safe, in order, as the Transaction Builder's MultiSend would make them
  await network.provider.send("hardhat_impersonateAccount", [safe]);
  await network.provider.send("hardhat_setBalance", [safe, "0x56BC75E2D63100000"]);
  const signer = await ethers.getSigner(safe);
  for (const t of batch.transactions) await (await signer.sendTransaction({ to: t.to, data: t.data })).wait();
  await network.provider.send("hardhat_stopImpersonatingAccount", [safe]);
  for (const [name, a] of set) {
    const c = new ethers.Contract(a, ABI, ethers.provider);
    const [o, p] = await Promise.all([c.owner(), c.pendingOwner()]);
    if (o !== safe || p !== ethers.ZeroAddress) throw new Error(`${name}: owner ${o}, pending ${p} after the batch`);
  }
  console.log("ACCEPTED: the Safe owns the timelock, the timelock owns all four");
  return batch;
}

module.exports = main;
if (!global.__EQ_NO_AUTORUN) main().catch((e) => { console.error(e); process.exit(1); });
