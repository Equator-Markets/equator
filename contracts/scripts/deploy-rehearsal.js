// Mainnet rehearsal of Equator lending (Credit P2P + Pool) with worthless test tokens.
// Prices: keeper-signed Hyperliquid mark + a stand-in TWAP pool the deployer keeps at the same mark
// (the real launch uses real pools and RedStone's push feeds, see deploy-production.js). tUSDC is pegged at $1,
// with the tUSDC/tUSDT stand-in pool as its depeg breaker.
//   REHEARSAL=1 npx hardhat run scripts/deploy-rehearsal.js --network elysium
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const tickFor = (usd, dec = 18, quoteDec = 6) => Math.floor(Math.log((usd * 10 ** quoteDec) / 10 ** dec) / Math.log(1.0001));

async function main() {
  const chainId = network.config.chainId;
  if (process.env.REHEARSAL !== "1") throw new Error("set REHEARSAL=1");
  const [deployer] = await ethers.getSigners();
  const keeper = new ethers.Wallet(process.env.KEEPER_PK).address;
  const hypeUsd = Number(process.env.HYPE_USD);
  if (!(hypeUsd > 0)) throw new Error("HYPE_USD missing");
  console.log("deployer", deployer.address, "keeper", keeper, "HYPE", hypeUsd);

  const T = await ethers.getContractFactory("MockERC20");
  const dep = async (f, ...a) => (await f.deploy(...a)).waitForDeployment();
  const tusdc = await dep(T, "Equator Rehearsal USDC (no value)", "tUSDC", 6);
  const tusdt = await dep(T, "Equator Rehearsal USDT (no value)", "tUSDT", 6);
  const thype = await dep(T, "Equator Rehearsal HYPE (no value)", "tHYPE", 18);
  const P = await ethers.getContractFactory("RehearsalTwapPool");
  const updater = process.env.TWAP_UPDATER;
  if (!ethers.isAddress(updater)) throw new Error("TWAP_UPDATER missing");
  const hypeTwap = await dep(P, thype.target, tusdc.target, tickFor(hypeUsd), updater);
  const usdcTwap = await dep(P, tusdc.target, tusdt.target, 0, updater);
  const pm = await dep(await ethers.getContractFactory("PriceModule"), deployer.address, keeper);
  const credit = await dep(await ethers.getContractFactory("EquatorCredit"), deployer.address, pm.target);

  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 100, feed: ethers.ZeroAddress, feedMaxAge: 0, pool: ethers.ZeroAddress, twapPeriod: 600, quoteDecimals: 6, ...o });
  await (await pm.configureToken(thype.target, cfg({ pool: hypeTwap.target }))).wait();
  await (await pm.setMarketLeads(thype.target, true)).wait(); // priced on Hyperliquid, like production WHYPE
  await (await pm.configurePegged(tusdc.target, 6, usdcTwap.target, 600, 6, 100, ethers.ZeroAddress, 0)).wait();

  const pool = await dep(await ethers.getContractFactory("EquatorPool"), tusdc.target, pm.target, deployer.address, deployer.address, keeper);

  // Credit (P2P): allowlist, 10% of interest, threshold loans on tHYPE up to 90%
  await (await credit.setFee(0, deployer.address)).wait();
  await (await credit.setAllowedTokens([tusdc.target, thype.target], true)).wait();
  await (await credit.setThresholdToken(thype.target, 9000)).wait();
  await (await credit.setCaps(tusdc.target, ethers.parseUnits("10000", 6), ethers.parseUnits("50000", 6))).wait();

  // Pool: tHYPE market 75 / 80 / back to 70 / backstop 85, cap 50k
  await (await pool.setMarket(thype.target, 7500, 8000, 7000, 8500, ethers.parseUnits("50000", 6))).wait();
  await (await tusdc.mint(deployer.address, ethers.parseUnits("200000", 6))).wait();
  await (await tusdc.approve(pool.target, ethers.MaxUint256)).wait();
  await (await pool.deposit(ethers.parseUnits("50000", 6), deployer.address)).wait();
  await (await pool.fundSafety(ethers.parseUnits("5000", 6))).wait();

  const out = {
    chainId,
    rehearsal: true,
    credit: credit.target,
    pool: pool.target,
    priceModule: pm.target,
    tUSDC: tusdc.target,
    tUSDT: tusdt.target,
    tHYPE: thype.target,
    hypeTwap: hypeTwap.target,
    usdcTwap: usdcTwap.target,
    keeper,
    twapUpdater: updater,
    owner: deployer.address,
  };
  console.log("DEPLOYED", JSON.stringify(out));
  fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "deployments", process.env.DEPLOYMENT_FILE || "rehearsal.json"), JSON.stringify(out, null, 2) + "\n");
}
main().catch((e) => { console.error(e); process.exit(1); });
