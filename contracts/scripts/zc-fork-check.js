// Fork-only check of the Zero Cool medium fixes against real Elysium tokens and pools: deploy + smoke test as
// prod-dryrun.js, then the new paths with real USDC (a beacon proxy), WHYPE, KNTQ and MONTRA.
//   FORK_URL=<elysium rpc> PRODUCTION=1 OWNER=<any> KEEPER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 FEE_RECIPIENT=<any> \
//     npx hardhat run scripts/zc-fork-check.js --network hardhat
// deployments/production.json is put back at the end.
global.__EQ_NO_AUTORUN = true;
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");
const deploy = require("./deploy-production.js");
const smoke = require("./production-smoke.js");
const file = path.join(__dirname, "..", "deployments", "production.json");
const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
const restore = () => (before ? fs.writeFileSync(file, before) : fs.rmSync(file, { force: true }));

const ok = (cond, msg) => {
  if (!cond) throw new Error("FAILED: " + msg);
  console.log("ok:", msg);
};
const reverts = async (p, name) => {
  try {
    await p;
  } catch (e) {
    const s = String(e.message || e);
    if (!name || s.includes(name)) return true;
    throw new Error(`reverted with something other than ${name}: ${s.slice(0, 300)}`);
  }
  return false;
};

async function checks() {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const T = d.tokens;
  const [me, keeper, lender] = await ethers.getSigners();
  const pm = await ethers.getContractAt("PriceModule", d.priceModule);
  const pool = await ethers.getContractAt("EquatorPool", d.pool);
  const credit = await ethers.getContractAt("EquatorCredit", d.credit);
  const erc = (a, s = me) => new ethers.Contract(a, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function deposit() payable"], s);
  const usdc = erc(T.USDC), whype = erc(T.WHYPE);
  const none = { price: 0, timestamp: 0, signature: "0x" };
  const sign = async (token, price) => {
    const ts = (await ethers.provider.getBlock("latest")).timestamp;
    const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 99901, d.priceModule, token, price, ts]));
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const USD = (n) => BigInt(n) * 10n ** 6n;

  console.log("\n--- M-04: liquidity floors on the real pools");
  for (const p of [T.WHYPE_TWAP, T.KNTQ_TWAP, T.MONTRA_TWAP]) {
    const c = new ethers.Contract(p, ["function liquidity() view returns (uint128)", "function observe(uint32[]) view returns (int56[],uint160[])"], ethers.provider);
    const [, s600] = await c.observe([600, 0]);
    const [, s1800] = await c.observe([1800, 0]);
    const hm = (w, s) => { const dlt = (s[1] - s[0]) & ((1n << 160n) - 1n); return dlt === 0n ? "inf" : ((BigInt(w) * ((1n << 160n) - 1n)) / (dlt << 32n)).toString(); };
    const floor = await pm.fallbackMinLiquidity(p);
    console.log(p, "liquidity now", (await c.liquidity()).toString(), "harmonic mean 600s", hm(600, s600), "1800s", hm(1800, s1800), "floor", floor.toString());
    ok(floor > 0n, `floor set for ${p}`);
  }

  console.log("\n--- M-07 / M-06: Credit payouts in real USDC fit the 150k gas allowance and park nothing");
  await network.provider.send("hardhat_impersonateAccount", [T.WHYPE_TWAP]);
  await network.provider.send("hardhat_setBalance", [T.WHYPE_TWAP, "0xde0b6b3a7640000"]);
  const whale = await ethers.getSigner(T.WHYPE_TWAP);
  await (await usdc.connect(whale).transfer(lender.address, USD(500))).wait();
  await (await usdc.connect(whale).transfer(me.address, USD(500))).wait();
  await (await whype.deposit({ value: ethers.parseEther("5") })).wait();
  await (await usdc.connect(lender).approve(credit.target, ethers.MaxUint256)).wait();
  await (await usdc.approve(credit.target, ethers.MaxUint256)).wait();
  await (await whype.approve(credit.target, ethers.MaxUint256)).wait();
  const exp = (await ethers.provider.getBlock("latest")).timestamp + 3600;
  const terms = { loanToken: T.USDC, collToken: T.WHYPE, principal: USD(100), collateral: ethers.parseEther("5"), aprBps: 1000, duration: 30 * 86400, thresholdBps: 0, bonusBps: 0 };
  await (await credit.connect(lender).createOffer(true, terms, ethers.ZeroAddress, exp, false)).wait();
  const offerId = await credit.offerCount();
  await (await credit.take(offerId, USD(100), none, none)).wait();
  const loanId = await credit.loanCount();
  const h0 = await whype.balanceOf(me.address);
  const rc = await (await credit.repay(loanId)).wait();
  console.log("repay gas used", rc.gasUsed.toString());
  ok((await credit.claimable(lender.address, T.USDC)) === 0n, "lender's USDC was paid, not parked");
  ok((await credit.claimable(d.feeRecipient, T.USDC)) === 0n, "fee was paid, not parked");
  ok((await whype.balanceOf(me.address)) - h0 === ethers.parseEther("5"), "borrower got the WHYPE back");
  ok(await credit.allowedToken(T.USDC), "USDC is still allowed");

  console.log("\n--- M-03: exact sends with real tokens");
  await (await credit.connect(lender).createOffer(true, terms, ethers.ZeroAddress, exp, false)).wait();
  const id2 = await credit.offerCount();
  const u0 = await usdc.balanceOf(lender.address);
  await (await credit.connect(lender).cancelOffer(id2)).wait();
  ok((await usdc.balanceOf(lender.address)) - u0 === USD(100), "cancel refunds exactly 100 USDC");

  console.log("\n--- M-05: Pool collateral withdrawal of real WHYPE");
  await (await whype.deposit({ value: ethers.parseEther("2") })).wait();
  await (await whype.approve(pool.target, ethers.MaxUint256)).wait();
  await (await pool.supplyCollateral(T.WHYPE, ethers.parseEther("2"), me.address)).wait();
  const w0 = await whype.balanceOf(me.address);
  await (await pool.withdrawCollateral(T.WHYPE, ethers.parseEther("2"), me.address, none, none)).wait();
  ok((await whype.balanceOf(me.address)) - w0 === ethers.parseEther("2"), "withdrew exactly 2 WHYPE");

  console.log("\n--- the keeper-free route on the real pools (second report: H-01, H-02, M-11)");
  const free = (t) => pm.getRiskPrices(T[t], T.USDC, none, none, true);
  ok(!(await pm.fallbackAllowed(T.WHYPE)), "route closed right after deploy");
  // the keeper's last word on each token: it bounds the keeper-free price of a token with no feed (MONTRA)
  for (const t of ["WHYPE", "KNTQ", "MONTRA"]) await (await pm.heartbeat(T[t], await sign(T[t], await pm.twapPrice(T[t])))).wait();
  ok(await reverts(pm.armFallback(T.WHYPE), "BadConfig"), "the route can't be armed while the keeper signs");
  await network.provider.send("evm_increaseTime", [16 * 60]);
  await network.provider.send("evm_mine", []);
  for (const t of ["WHYPE", "KNTQ", "MONTRA"]) {
    ok(!(await pm.fallbackAllowed(T[t])), `${t}: still closed after 16 minutes of silence, until armed`);
    await (await pm.armFallback(T[t])).wait();
    ok(await reverts(free(t), "NotEnoughSources"), `${t}: armed, closed for the delay`);
  }
  await network.provider.send("evm_increaseTime", [5 * 60 + 1]);
  await network.provider.send("evm_mine", []);
  for (const t of ["WHYPE", "KNTQ", "MONTRA"]) {
    ok(await pm.fallbackAllowed(T[t]), `${t}: route open 5 minutes after it was armed`);
    const [pa] = await free(t);
    console.log(`  ${t} keeper-free price $${ethers.formatEther(pa)} (TWAP $${ethers.formatEther(await pm.twapPrice(T[t]))}, feed $${ethers.formatEther(await pm.feedPrice(T[t]))})`);
  }
  // a floor above what the pool shows: ThinPool (a parked tail shows far less than its normal depth)
  await network.provider.send("hardhat_impersonateAccount", [d.owner]);
  await network.provider.send("hardhat_setBalance", [d.owner, "0xde0b6b3a7640000"]);
  const own = await ethers.getSigner(d.owner);
  if ((await pm.owner()) !== d.owner) await (await pm.connect(own).acceptOwnership()).wait();
  const floorW = await pm.fallbackMinLiquidity(T.WHYPE_TWAP);
  await (await pm.connect(own).setFallbackMinLiquidity(T.WHYPE_TWAP, 2n ** 127n)).wait();
  ok(await reverts(free("WHYPE"), "ThinPool"), "WHYPE: ThinPool when the pool shows less than its floor");
  ok(await reverts(free("MONTRA"), "ThinPool"), "MONTRA: its WHYPE hop is checked too");
  await (await pm.connect(own).setFallbackMinLiquidity(T.WHYPE_TWAP, floorW)).wait();
  // heartbeat closes it again
  await (await pm.heartbeat(T.WHYPE, await sign(T.WHYPE, await pm.twapPrice(T.WHYPE)))).wait();
  ok(!(await pm.fallbackAllowed(T.WHYPE)), "a heartbeat closes the route");
  console.log("\nZC FORK CHECK OK");
}

deploy()
  .then(smoke)
  .then(checks)
  .then(restore, (e) => {
    restore();
    console.error(e);
    process.exit(1);
  });
