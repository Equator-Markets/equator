// Local end-to-end setup for the keeper: mock tokens and TWAP pool, PriceModule (keeper + TWAP), Pool and Credit.
//   npx hardhat node &   KEEPER_PK=0x.. npx hardhat run scripts/deploy-local.js --network localhost
const fs = require("fs");
const { ethers } = require("hardhat");

const tickFor = (usd) => Math.floor(Math.log((usd * 1e6) / 1e18) / Math.log(1.0001));

async function main() {
  const [deployer] = await ethers.getSigners();
  const keeper = new ethers.Wallet(process.env.KEEPER_PK).address;
  const T = await ethers.getContractFactory("MockERC20");
  const usdc = await T.deploy("USD Coin", "USDC", 6);
  const usdt = await T.deploy("Tether", "USDT", 6);
  const hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
  const P = await ethers.getContractFactory("MockV3Pool");
  const twap = await P.deploy(hype.target, usdc.target, tickFor(40));
  const spool = await P.deploy(usdc.target, usdt.target, 0);
  const pm = await (await ethers.getContractFactory("PriceModule")).deploy(deployer.address, keeper);
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 0, pool: ethers.ZeroAddress, twapPeriod: 600, quoteDecimals: 6, ...o });
  await (await pm.configureToken(hype.target, cfg({ pool: twap.target }))).wait();
  await (await pm.setMarketLeads(hype.target, true)).wait(); // priced on Hyperliquid, like production WHYPE
  await (await pm.configurePegged(usdc.target, 6, spool.target, 600, 6, 100, ethers.ZeroAddress, 0)).wait();
  const credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(deployer.address, pm.target);
  await (await credit.setAllowedTokens([usdc.target, hype.target], true)).wait();
  await (await credit.setThresholdToken(hype.target, 9000)).wait();
  await (await credit.setCaps(usdc.target, ethers.parseUnits("10000", 6), ethers.parseUnits("50000", 6))).wait();
  await (await credit.setMinPrincipal(usdc.target, ethers.parseUnits("10", 6))).wait();
  const pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, deployer.address, deployer.address, keeper);
  await (await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, ethers.parseUnits("100000", 6))).wait();
  await (await pool.setMinDebt(ethers.parseUnits("10", 6))).wait();
  await (await usdc.mint(deployer.address, ethers.parseUnits("100000", 6))).wait();
  await (await usdc.approve(pool.target, ethers.MaxUint256)).wait();
  await (await pool.deposit(ethers.parseUnits("50000", 6), deployer.address)).wait();
  const out = { usdc: usdc.target, hype: hype.target, twap: twap.target, pm: pm.target, credit: credit.target, pool: pool.target, keeper };
  fs.writeFileSync(process.env.OUT || "local.json", JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out));
}
main().catch((e) => { console.error(e); process.exit(1); });
