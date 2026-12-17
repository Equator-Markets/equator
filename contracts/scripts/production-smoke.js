// Fork-only smoke test of a production deploy (deployments/production.json) with real Elysium tokens and feeds.
//   FORK_URL=https://rpc.elysium.kinetiq.xyz npx hardhat run scripts/production-smoke.js --network hardhat
// Prices (audit 3, fix plan v7): the "keeper" signer (hardhat account #1) signs K; F is RedStone's answer in USDC.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

// a USDC holder on Elysium (the Aero USDC/WHYPE pool), impersonated on the fork only
const USDC_WHALE = "0x97796d80b6a1db78632f7451196b04f307329eb6";

async function main() {
  if (!process.env.FORK_URL || network.name !== "hardhat") throw new Error("fork only");
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "production.json"), "utf8"));
  const [me, keeper] = await ethers.getSigners();
  if (keeper.address !== d.keeper) throw new Error("deploy with KEEPER = hardhat account #1 for the smoke test");
  const T = d.tokens;
  const erc = (a) => new ethers.Contract(a, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function deposit() payable"], me);
  const pm = await ethers.getContractAt("PriceModule", d.priceModule);
  const pool = await ethers.getContractAt("EquatorPool", d.pool);
  const credit = await ethers.getContractAt("EquatorCredit", d.credit);
  const otc = d.otc ? await ethers.getContractAt("EquatorOTC", d.otc) : null;
  const none = { price: 0, timestamp: 0, signature: "0x" };
  const sign = async (token, price) => {
    const ts = (await ethers.provider.getBlock("latest")).timestamp;
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 99901, d.priceModule, token, price, ts]));
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const reverts = async (p, what) => {
    try {
      await p;
    } catch {
      return;
    }
    throw new Error(`${what} did not revert`);
  };
  const eq = (a, b, what) => {
    if (a !== b) throw new Error(`${what}: ${a} is not ${b}`);
  };

  // F from the real feeds, and the switches
  const fH = await pm.feedPrice(T.WHYPE);
  if (fH === 0n) throw new Error("no valid F on the fork");
  console.log(`F: WHYPE ${ethers.formatEther(fH)} USDC`);
  eq(await pm.usdToken(), ethers.getAddress(T.USDC), "usdToken");
  eq(await pm.routeB(T.WHYPE), true, "WHYPE route B");
  eq(await pm.keeperAlone(T.WHYPE), true, "WHYPE K alone");
  // fix review ZC-M-32, ZC-M-33: KNTQ is priced nowhere. ZC-M-30, ZC-M-36: the two ages
  eq(await pm.isEnabled(T.KNTQ), false, "KNTQ in PriceModule");
  eq(await pm.isEnabled(T.MONTRA), false, "MONTRA in PriceModule");
  eq(await pm.keeperMaxAge(), 15n, "keeperMaxAge");
  eq(await pm.ROUTE_B_MAX_AGE(), 120n, "ROUTE_B_MAX_AGE");
  eq(await pm.feedOff(T.WHYPE), false, "feed off");
  eq(await credit.maxThresholdBps(T.WHYPE), 8000n, "WHYPE Credit level");
  eq(await credit.maxThresholdBps(T.KNTQ), 0n, "KNTQ Credit level");
  if ((await credit.minPrincipal(T.KNTQ)) === 0n) throw new Error("no smallest KNTQ loan");
  eq(await credit.maxThresholdBps(T.MONTRA), 0n, "MONTRA Credit level");
  eq((await pool.markets(T.WHYPE)).bonusBps, 600n, "WHYPE bonus");
  eq((await pool.markets(T.KNTQ)).enabled, false, "KNTQ Pool market");
  const ten = 10n * 10n ** 6n;
  if ((await pool.minDebt()) !== ten || (await credit.minPrincipal(T.USDC)) !== ten) throw new Error("the 10 USDC minimums are not set");

  // opens at min(K, F), liquidations triggered at max(K, F), paid at the lower one floored 5% under the trigger
  const k4 = (fH * 96n) / 100n, k10 = (fH * 90n) / 100n;
  const [openAtF] = await pm.getRiskPrices(T.WHYPE, T.USDC, await sign(T.WHYPE, fH), none, false);
  eq(openAtF, fH, "open with K = F");
  const [openLow] = await pm.getRiskPrices(T.WHYPE, T.USDC, await sign(T.WHYPE, k4), none, false);
  eq(openLow, k4, "open with K 4% under F");
  const [trig4, , pay4] = await pm.getLiquidationPrices(T.WHYPE, T.USDC, await sign(T.WHYPE, k4), none);
  eq(trig4, fH, "trigger with K 4% under F");
  eq(pay4, k4, "pay with K 4% under F");
  const [, , pay10] = await pm.getLiquidationPrices(T.WHYPE, T.USDC, await sign(T.WHYPE, k10), none);
  eq(pay10, fH - (fH * 500n) / 10000n, "pay floor with K 10% under F");
  console.log("prices: opens at min(K, F), liquidations at max(K, F), pay floored 5% under the trigger");

  // route B is closed right after the deploy, and can't be armed before 3 minutes of silence; KNTQ has no price
  if (await pm.fallbackAllowed(T.WHYPE)) throw new Error("route B is open right after the deploy");
  await reverts(pm.armFallback.staticCall(T.WHYPE), "armFallback with no silence");
  await reverts(pm.getRiskPrices(T.KNTQ, T.USDC, none, none, true), "a KNTQ price read");
  // Audit N-04: ownership can't be renounced
  for (const c of [pm, pool, credit, otc].filter(Boolean)) await reverts(c.renounceOwnership.staticCall(), "renounceOwnership");

  // the Pool: deposit, borrow at 50%, refused past 75%, repay
  await network.provider.send("hardhat_impersonateAccount", [USDC_WHALE]);
  await network.provider.send("hardhat_setBalance", [USDC_WHALE, "0xde0b6b3a7640000"]);
  const whale = await ethers.getSigner(USDC_WHALE);
  const usdc = erc(T.USDC);
  await (await usdc.connect(whale).transfer(me.address, 5000n * 10n ** 6n)).wait();
  const whype = erc(T.WHYPE);
  await (await whype.deposit({ value: ethers.parseEther("20") })).wait();
  await (await usdc.approve(pool.target, ethers.MaxUint256)).wait();
  await (await whype.approve(pool.target, ethers.MaxUint256)).wait();
  await (await pool.deposit(3000n * 10n ** 6n, me.address)).wait();
  await (await pool.fundSafety(100n * 10n ** 6n)).wait();
  await (await pool.supplyCollateral(T.WHYPE, ethers.parseEther("20"), me.address)).wait();
  const value = fH * 20n; // USDC value of 20 WHYPE, 18 decimals
  const amt = ((value * 50n) / 100n) / 10n ** 12n;
  await (await pool.borrow(T.WHYPE, amt, me.address, await sign(T.WHYPE, fH), none)).wait();
  console.log("borrowed", ethers.formatUnits(amt, 6), "USDC against 20 WHYPE");
  await reverts(pool.borrow.staticCall(T.WHYPE, ((value * 80n) / 100n) / 10n ** 12n, me.address, await sign(T.WHYPE, fH), none), "a borrow past 75%");
  // "feed off", sent through the timelock's instant path (the deployer still owns the timelock on the fork): opens
  // stop, a WHYPE liquidation goes on at K alone, at once (the signer is the one set at deployment)
  const tl = await ethers.getContractAt("OwnerTimelock", d.timelock);
  const feedOff = (on) => tl.instant(pm.target, pm.interface.encodeFunctionData("setFeedOff", [T.WHYPE, on]));
  await reverts(pm.setFeedOff.staticCall(T.WHYPE, true), "setFeedOff sent to PriceModule directly");
  await (await feedOff(true)).wait();
  await reverts(pool.borrow.staticCall(T.WHYPE, ten, me.address, await sign(T.WHYPE, fH), none), "a borrow with F off");
  const [kAlone] = await pm.getRiskPrices(T.WHYPE, T.USDC, await sign(T.WHYPE, k10), none, true);
  eq(kAlone, k10, "liquidation at K alone with F off");
  await (await feedOff(false)).wait();
  await (await pool.repay(T.WHYPE, ethers.MaxUint256, me.address)).wait();
  console.log("repaid; vault assets", ethers.formatUnits(await pool.totalAssets(), 6));

  for (const t of ["USDC", "WHYPE", "KNTQ", "MONTRA"]) {
    if (!(await credit.allowedToken(T[t]))) throw new Error(`${t} not allowed in Credit`);
    if (otc && !(await otc.allowedToken(T[t]))) throw new Error(`${t} not allowed in the OTC`);
  }
  console.log("allowlists ok; Credit interest fee bps", (await credit.interestFeeBps()).toString(), otc ? `; OTC fee bps ${await otc.feeBps()}` : "");
  for (const c of [pm, pool, credit, otc].filter(Boolean)) eq(await c.owner(), ethers.getAddress(d.timelock), "owner is the timelock");
  eq(await tl.pendingOwner(), ethers.getAddress(d.owner), "pending owner of the timelock");
  console.log("owner of all four: the timelock", d.timelock, "- its pending owner:", d.owner);
  console.log("SMOKE OK");
}
module.exports = main;
if (!global.__EQ_NO_AUTORUN) main().catch((e) => { console.error(e); process.exit(1); });
