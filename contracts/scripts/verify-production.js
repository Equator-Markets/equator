// Publishes the source of the five deployed contracts on the explorer, so that anyone can match the live code to the
// audited commit (fix review of audit 3, rollout step after the check).
//
//   npx hardhat run scripts/verify-production.js --network elysium             writes deployments/verify/*.json
//   SUBMIT=1 npx hardhat run scripts/verify-production.js --network elysium    and sends each to the explorer
//
// For each contract it writes the compiler's standard JSON input of this checkout's build (the exact sources and
// settings, the Pool's and Credit's optimizer runs included), and the compiler version, contract name and
// ABI-encoded constructor arguments that go with it. Those four are what a Blockscout explorer asks for under
// "Verify & publish" with the method "Solidity (Standard JSON input)", by hand or through its API. SUBMIT=1 uses
// the API (EXPLORER_API, default https://elysium.kinetiq.xyz/api). Run production-check.js first: it proves the
// deployed code is this build, which is why the explorer will accept these files.
const fs = require("fs");
const path = require("path");
const { ethers, artifacts } = require("hardhat");

async function main() {
  const dir = path.join(__dirname, "..", "deployments");
  const d = JSON.parse(fs.readFileSync(path.join(dir, "production.json"), "utf8"));
  if (!d.timelock) throw new Error("production.json names no timelock: this is not a deployment of the new set");
  const out = path.join(dir, "verify");
  fs.mkdirSync(out, { recursive: true });
  const compiler = "v" + require("solc").version().split(".").slice(0, 3).join("."); // v0.8.28+commit.7893614a
  const set = {
    PriceModule: [d.priceModule, [d.deployer, d.keeper]],
    EquatorCredit: [d.credit, [d.deployer, d.priceModule]],
    EquatorPool: [d.pool, [d.tokens.USDC, d.priceModule, d.deployer, d.feeRecipient, d.keeper]],
    EquatorOTC: [d.otc, [d.deployer]],
    OwnerTimelock: [d.timelock, [d.deployer, d.priceModule, d.pool, d.credit, d.otc]],
  };
  const api = (process.env.EXPLORER_API || "https://elysium.kinetiq.xyz/api").replace(/\/$/, "");
  for (const [name, [address, args]] of Object.entries(set)) {
    const fq = `contracts/${name}.sol:${name}`;
    const info = await artifacts.getBuildInfo(fq);
    if (!info) throw new Error(`no build info for ${fq}: run npx hardhat compile`);
    const art = await artifacts.readArtifact(fq);
    const constructorArgs = new ethers.Interface(art.abi).encodeDeploy(args).slice(2);
    const input = path.join(out, `${name}.standard-input.json`);
    fs.writeFileSync(input, JSON.stringify(info.input));
    fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ address, compiler, contractName: fq, constructorArgs, standardInput: path.basename(input), license: "mit" }, null, 2) + "\n");
    console.log(`${name} ${address}: compiler ${compiler}, constructor arguments ${constructorArgs.length / 2} bytes, wrote ${path.relative(path.join(__dirname, ".."), input)}`);
    if (process.env.SUBMIT !== "1") continue;
    const form = new FormData();
    form.append("compiler_version", compiler);
    form.append("contract_name", fq);
    form.append("license_type", "mit");
    form.append("autodetect_constructor_args", "false");
    form.append("constructor_args", constructorArgs);
    form.append("files[0]", new Blob([JSON.stringify(info.input)], { type: "application/json" }), `${name}.json`);
    const r = await fetch(`${api}/v2/smart-contracts/${address}/verification/via/standard-input`, { method: "POST", body: form });
    console.log(`  explorer answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    if (!r.ok) process.exitCode = 1;
  }
}

module.exports = main;
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
