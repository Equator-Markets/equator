// Deploys Equator Credit with worthless test tokens: tHYPE priced by the keeper-signed Hyperliquid mark and a
// stand-in TWAP pool that TWAP_UPDATER keeps at the same mark (HYPE_USD is its first price), tUSDC pegged at $1.
//   npx hardhat run scripts/deploy-testnet.js --network elysiumTestnet
//   REHEARSAL=1 npx hardhat run scripts/deploy-testnet.js --network elysium   (mainnet rehearsal: test tokens only, no real funds)
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const chainId = network.config.chainId;
  const rehearsal = chainId === 99901;
  if (chainId !== 99801 && !(rehearsal && process.env.REHEARSAL === "1")) throw new Error("testnet, or mainnet with REHEARSAL=1 only");
  const [deployer] = await ethers.getSigners();
  const keeper = new ethers.Wallet(process.env.KEEPER_PK).address;
  console.log("deployer", deployer.address, "keeper", keeper);

  const T = await ethers.getContractFactory("MockERC20");
  const tusdc = await (await T.deploy(rehearsal ? "Equator Rehearsal USDC (no value)" : "Test USDC", "tUSDC", 6)).waitForDeployment();
  const thype = await (await T.deploy(rehearsal ? "Equator Rehearsal HYPE (no value)" : "Test HYPE", "tHYPE", 18)).waitForDeployment();
  const pm = await (await (await ethers.getContractFactory("PriceModule")).deploy(deployer.address, keeper)).waitForDeployment();
  const credit = await (await (await ethers.getContractFactory("EquatorCredit")).deploy(deployer.address, pm.target)).waitForDeployment();

  // every token that is not pegged needs a pool: a stand-in the updater keeps at the Hyperliquid mark
  const hypeUsd = Number(process.env.HYPE_USD);
  if (!(hypeUsd > 0)) throw new Error("HYPE_USD missing");
  const updater = process.env.TWAP_UPDATER;
  if (!ethers.isAddress(updater)) throw new Error("TWAP_UPDATER missing");
  const tick = Math.floor(Math.log((hypeUsd * 1e6) / 1e18) / Math.log(1.0001));
  const hypeTwap = await (await (await ethers.getContractFactory("RehearsalTwapPool")).deploy(thype.target, tusdc.target, tick, updater)).waitForDeployment();
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 100, feed: ethers.ZeroAddress, feedMaxAge: 0, pool: ethers.ZeroAddress, twapPeriod: 600, quoteDecimals: 6, ...o });
  await (await pm.configureToken(thype.target, cfg({ pool: hypeTwap.target }))).wait();
  await (await pm.setMarketLeads(thype.target, true)).wait();
  await (await pm.configurePegged(tusdc.target, 6, ethers.ZeroAddress, 0, 0, 100, ethers.ZeroAddress, 0)).wait();
  await (await credit.setAllowedTokens([tusdc.target, thype.target], true)).wait();
  await (await credit.setFee(25, deployer.address)).wait();
  await (await credit.setThresholdToken(thype.target, 9000)).wait();
  await (await credit.setCaps(tusdc.target, ethers.parseUnits("10000", 6), ethers.parseUnits("50000", 6))).wait();

  const out = { chainId, rehearsal, credit: credit.target, priceModule: pm.target, tUSDC: tusdc.target, tHYPE: thype.target, hypeTwap: hypeTwap.target, keeper, owner: deployer.address };
  console.log("DEPLOYED", JSON.stringify(out));
  fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "deployments", process.env.DEPLOYMENT_FILE || "testnet.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(out);
  console.log(
    "keeper TOKENS=" +
      JSON.stringify([
        { address: thype.target, hl: "HYPE", market: "perp" },
        { address: tusdc.target, hl: "USDC", market: "usd" },
      ])
  );
}
main().catch((e) => { console.error(e); process.exit(1); });
