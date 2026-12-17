// Redeploy only the EquatorPool (e.g. after a share-token rename), reusing the live PriceModule and Credit.
//   PRODUCTION=1 OWNER=0x.. KEEPER=0x.. FEE_RECIPIENT=0x.. npx hardhat run scripts/deploy-pool-only.js --network elysium
// Reads and updates deployments/production.json. Nothing is deposited; OWNER must acceptOwnership() on the new pool.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  if (process.env.PRODUCTION !== "1") throw new Error("set PRODUCTION=1");
  if (network.config.chainId !== 99901 && !process.env.FORK_URL) throw new Error("not Elysium mainnet");
  const file = path.join(__dirname, "..", "deployments", "production.json");
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const [deployer] = await ethers.getSigners();
  const owner = ethers.getAddress(process.env.OWNER);
  const keeper = ethers.getAddress(process.env.KEEPER);
  const feeTo = ethers.getAddress(process.env.FEE_RECIPIENT);
  const num = (k, v) => (process.env[k] ? Number(process.env[k]) : v);
  const usdc = (k, v) => ethers.parseUnits(String(num(k, v)), 6);
  const send = async (p) => (await p).wait();

  const pool = await (await (await ethers.getContractFactory("EquatorPool")).deploy(d.tokens.USDC, d.priceModule, deployer.address, feeTo, keeper)).waitForDeployment();
  await send(pool.setMarket(d.tokens.WHYPE, 7500, 8000, 7000, 8500, usdc("POOL_CAP_HYPE_USDC", 25000)));
  await send(pool.setMarket(d.tokens.KNTQ, 7500, 8000, 7000, 8500, usdc("POOL_CAP_KNTQ_USDC", 10000)));
  await send(pool.setMinDebt(usdc("MIN_LOAN_USDC", 10))); // as deploy-production.js: without it this pool takes dust loans
  if (owner !== deployer.address) await send(pool.transferOwnership(owner));
  console.log("POOL", pool.target, await pool.name(), await pool.symbol());

  const out = { ...d, replacedPools: [...(d.replacedPools || []), d.pool], pool: pool.target, poolFromBlock: await ethers.provider.getBlockNumber() };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log("DEPLOYED", JSON.stringify(out));
}
main().catch((e) => { console.error(e); process.exit(1); });
