// The Safe's pause batch for the set that is about to be replaced (fix review of audit 3: the first step of the
// rollout, before the new set is deployed).
//
//   npx hardhat run scripts/pause-batch.js --network elysium            writes deployments/safe-pause-batch.json
//   CHECK=1 npx hardhat run scripts/pause-batch.js --network elysium    after the Safe ran it: reads only, and fails
//                                                                       unless all three are paused and hold nothing
//   (in prod-rehearsal.js, on a fork)                                   also runs each call as the Safe
//
// The file is in the Transaction Builder's format, as safe-acceptance-batch.json: pause() on the Pool, the Credit
// and the OTC that deployments/production.json lists as the live set (OLD_SET=replaces: the set it lists as
// replaced, for a run after the deploy). The PriceModule has no pause.
//
// Why first: a keeper signature names the PriceModule it is for. Once the keeper signs for the new one, a position
// opened on the old set has no keeper price any more, and a paused Credit refuses its liquidation. So the old set
// stops taking new positions before anything else happens, while it is empty. A pause stops new collateral,
// borrows, offers, loans and fills; repay, withdraw, cancel and claims stay open.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const ABI = ["function owner() view returns (address)", "function paused() view returns (bool)", "function pause()"];
const ERC = ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"];

async function main({ execute = false, check = process.env.CHECK === "1" } = {}) {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "production.json"), "utf8"));
  const safe = ethers.getAddress(d.owner);
  const src = process.env.OLD_SET === "replaces" ? d.replaces : d;
  if (!src?.pool || !src?.credit || !src?.otc) throw new Error("no Pool, Credit and OTC to pause in production.json");
  const set = [["EquatorPool", src.pool], ["EquatorCredit", src.credit], ["EquatorOTC", src.otc]];
  const iface = new ethers.Interface(ABI);
  // what each holds, and whether it is paused already
  const state = async () => {
    const rows = [];
    for (const [name, a] of set) {
      const c = new ethers.Contract(a, ABI, ethers.provider);
      const [owner, paused] = await Promise.all([c.owner(), c.paused()]);
      const holds = [];
      for (const [sym, t] of Object.entries(d.tokens)) {
        const e = new ethers.Contract(t, ERC, ethers.provider);
        const b = await e.balanceOf(a);
        if (b !== 0n) holds.push(`${ethers.formatUnits(b, await e.decimals())} ${sym}`);
      }
      rows.push({ name, a, owner, paused, holds });
      console.log(`${name} ${a}: ${paused ? "paused" : "open"}, holds ${holds.length ? holds.join(", ") : "nothing"}`);
    }
    return rows;
  };
  const rows = await state();
  if (check) {
    const bad = rows.filter((r) => !r.paused || r.holds.length);
    console.log(bad.length ? `NOT READY: ${bad.map((r) => `${r.name} ${r.paused ? "holds funds" : "is open"}`).join(", ")}` : "PAUSED AND EMPTY: the new set can be deployed");
    if (bad.length) process.exitCode = 1;
    return { rows, ok: !bad.length };
  }
  for (const r of rows) if (r.owner !== safe) throw new Error(`${r.name} ${r.a}: the owner is ${r.owner}, not the Safe ${safe}`);
  const open = rows.filter((r) => !r.paused);
  if (!open.length) return void console.log("all three are paused already: nothing to write");
  // a contract that holds funds can still be paused (exits stay open), but then the keeper must stay on the old
  // PriceModule until those positions are closed: say so
  for (const r of rows) if (r.holds.length) console.log(`NOTE: ${r.name} holds funds. Keep a keeper on the old PriceModule until they are gone.`);
  const batch = {
    version: "1.0",
    chainId: "99901",
    createdAt: Date.now(),
    meta: {
      name: "Equator: pause the set that is being replaced",
      description: `pause() on ${open.map((r) => `${r.name} ${r.a}`).join(", ")}`,
      txBuilderVersion: "1.16.5",
      createdFromSafeAddress: safe,
      createdFromOwnerAddress: "",
    },
    transactions: open.map((r) => ({ to: r.a, value: "0", data: iface.encodeFunctionData("pause"), contractMethod: null, contractInputsValues: null })),
  };
  const file = path.join(__dirname, "..", "deployments", "safe-pause-batch.json");
  fs.writeFileSync(file, JSON.stringify(batch, null, 2) + "\n");
  console.log("wrote", file);

  if (!execute) return batch;
  if (network.name !== "hardhat") throw new Error("the batch runs as the Safe only on a fork");
  await network.provider.send("hardhat_impersonateAccount", [safe]);
  await network.provider.send("hardhat_setBalance", [safe, "0x56BC75E2D63100000"]);
  const signer = await ethers.getSigner(safe);
  for (const t of batch.transactions) await (await signer.sendTransaction({ to: t.to, data: t.data })).wait();
  await network.provider.send("hardhat_stopImpersonatingAccount", [safe]);
  const after = await main({ check: true });
  if (!after.ok) throw new Error("the old set is not paused and empty after the batch");
  return batch;
}

module.exports = main;
if (!global.__EQ_NO_AUTORUN) main().catch((e) => { console.error(e); process.exit(1); });
