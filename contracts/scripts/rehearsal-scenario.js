// Mainnet rehearsal scenario (worthless test tokens), run while the keeper is up.
// P2P:  1. standard loan, repaid   2. counter-offer, accepted, repaid   3. a threshold loan that would open at
//          85% against an 80% level is refused (C1)
// Pool: 4. two positions at 70% LTV; the market's liquidation level is lowered under them (as if price fell)
//          -> the keeper flags both; a public liquidator takes one at the 5% bonus; the keeper backstops the
//          other with its own USDC after 60s (the safety fund is untouched). Then the market is restored.
const { ethers } = require("hardhat");
const d = require("../deployments/" + (process.env.DEPLOYMENT_FILE || "rehearsal.json"));
const KEEPER_URL = process.env.KEEPER_URL || "http://127.0.0.1:8081";

const u = (n, dec = 18) => ethers.parseUnits(String(n), dec);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prices = async () => (await (await fetch(`${KEEPER_URL}/prices`)).json()).prices;
const kp = (s) => ({ price: s.price, timestamp: s.timestamp, signature: s.signature });
const NONE = { price: 0, timestamp: 0, signature: "0x" }; // standard loans read no price
const wait = async (label, fn, secs) => {
  for (let i = 0; i < secs / 3; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(3000);
  }
  throw new Error(`timed out: ${label}`);
};

async function main() {
  const [lender, borrower] = await ethers.getSigners();
  // on a quiet chain the head can be older than a fresh signed price; make a block first (see keeper.mjs)
  const fresh = async () => {
    const head = await ethers.provider.getBlock("latest");
    if (Math.floor(Date.now() / 1000) - Number(head.timestamp) > 8) await (await lender.sendTransaction({ to: lender.address, value: 0 })).wait();
  };
  const credit = await ethers.getContractAt("EquatorCredit", d.credit);
  const pool = await ethers.getContractAt("EquatorPool", d.pool);
  const usdc = await ethers.getContractAt("MockERC20", d.tUSDC);
  const hype = await ethers.getContractAt("MockERC20", d.tHYPE);
  const H = ethers.getAddress(d.tHYPE), U = ethers.getAddress(d.tUSDC);
  for (const s of [lender, borrower]) {
    await (await usdc.connect(s).mint(s.address, u(100000, 6))).wait();
    await (await hype.connect(s).mint(s.address, u(10000))).wait();
    for (const spender of [d.credit, d.pool]) {
      await (await usdc.connect(s).approve(spender, ethers.MaxUint256)).wait();
      await (await hype.connect(s).approve(spender, ethers.MaxUint256)).wait();
    }
  }
  const px = Number((await prices())[H].usd);
  console.log("HYPE mark", px);

  // ---------------------------------------------------------------- P2P
  const exp = () => Math.floor(Date.now() / 1000) + 3600;
  const terms = (o) => ({ loanToken: d.tUSDC, collToken: d.tHYPE, aprBps: 12000, duration: 30 * 86400, thresholdBps: 0, bonusBps: 0, ...o });
  const status = async (id) => ["None", "Active", "Repaid", "Defaulted", "Liquidated"][Number((await credit.getLoan(id)).status)];

  await (await credit.connect(borrower).createOffer(false, terms({ principal: u(1000, 6), collateral: u((2000 / px).toFixed(6)) }), ethers.ZeroAddress, exp(), false)).wait();
  await (await credit.connect(lender).take(await credit.offerCount(), u(1000, 6), NONE, NONE)).wait();
  let id = await credit.loanCount();
  await (await credit.connect(borrower).repay(id)).wait();
  console.log(`1. P2P standard loan ${id}: ${await status(id)}`);

  await (await credit.connect(borrower).createOffer(false, terms({ principal: u(2000, 6), collateral: u((4000 / px).toFixed(6)) }), ethers.ZeroAddress, exp(), false)).wait();
  const oid = await credit.offerCount();
  await (await credit.connect(lender).proposeCounter(oid, terms({ principal: u(1500, 6), collateral: u((4000 / px).toFixed(6)), aprBps: 15000 }), exp())).wait();
  await (await credit.connect(borrower).acceptCounter(await credit.counterCount(), NONE, NONE)).wait();
  id = await credit.loanCount();
  await (await credit.connect(borrower).repay(id)).wait();
  console.log(`2. P2P countered loan ${id}: ${await status(id)}`);

  await (await credit.connect(borrower).createOffer(false, terms({ principal: u(850, 6), collateral: u((1000 / px).toFixed(6)), thresholdBps: 8000, bonusBps: 500 }), ethers.ZeroAddress, exp(), false)).wait();
  await fresh();
  const p3 = await prices();
  try {
    await credit.connect(lender).take.staticCall(await credit.offerCount(), u(850, 6), kp(p3[H]), kp(p3[U]));
    throw new Error("a threshold loan opening at 85% against 80% was accepted");
  } catch (e) {
    if (!String(e.message).includes("OpensLiquidatable") && !String(e.data || "").startsWith(credit.interface.getError("OpensLiquidatable").selector)) throw e;
  }
  await (await credit.connect(borrower).cancelOffer(await credit.offerCount())).wait();
  console.log("3. P2P threshold loan at ~85% LTV vs an 80% level: refused at opening (OpensLiquidatable)");

  // ---------------------------------------------------------------- Pool
  const collAmt = u((2000 / px).toFixed(6)); // $2,000 of tHYPE each
  for (const s of [lender, borrower]) {
    await (await pool.connect(s).supplyCollateral(d.tHYPE, collAmt, s.address)).wait();
    await fresh();
    const p = await prices();
    await (await pool.connect(s).borrow(d.tHYPE, u(1400, 6), s.address, kp(p[H]), kp(p[U]))).wait();
  }
  console.log(`4. pool: two positions borrowed 1,400 tUSDC against $2,000 of tHYPE (70% LTV)`);
  // lower the market under them: liquidation from 65%, back to 55%, backstop at 75%
  await (await pool.connect(lender).setMarket(d.tHYPE, 6000, 6500, 5500, 7500, u(50000, 6))).wait();
  await wait("keeper flags both", async () => {
    const a = await pool.positions(d.tHYPE, lender.address), b = await pool.positions(d.tHYPE, borrower.address);
    return a.liqStart > 0n && b.liqStart > 0n;
  }, 60);
  console.log(`   keeper flagged both positions (bonus clock started)`);

  // public liquidation of the lender's position by the borrower wallet
  const h0 = await hype.balanceOf(borrower.address), us0 = await usdc.balanceOf(borrower.address);
  await fresh();
  const p = await prices();
  await (await pool.connect(borrower).liquidate(d.tHYPE, lender.address, ethers.MaxUint256, kp(p[H]), kp(p[U]))).wait();
  const repaid = us0 - (await usdc.balanceOf(borrower.address)), seized = (await hype.balanceOf(borrower.address)) - h0;
  const after = await pool.debtOf(d.tHYPE, lender.address);
  const seizedUsd = Number(ethers.formatUnits(seized, 18)) * px;
  console.log(`   public liquidation: repaid ${ethers.formatUnits(repaid, 6)} tUSDC, took tHYPE worth ~$${seizedUsd.toFixed(2)} (bonus ~${((seizedUsd / Number(ethers.formatUnits(repaid, 6)) - 1) * 100).toFixed(2)}%), debt left ${ethers.formatUnits(after, 6)}`);

  // keeper backstop on the borrower's position, paid with the keeper's own tUSDC
  const keeperAddr = d.keeper;
  if ((await usdc.balanceOf(keeperAddr)) < u(5000, 6)) await (await usdc.connect(lender).mint(keeperAddr, u(5000, 6))).wait();
  const sf0 = await pool.safetyFund();
  const d0 = await pool.debtOf(d.tHYPE, borrower.address);
  const k0 = await usdc.balanceOf(keeperAddr);
  const t4 = Date.now();
  await wait("keeper backstop", async () => (await pool.debtOf(d.tHYPE, borrower.address)) < d0 / 2n, 150);
  const left = await pool.debtOf(d.tHYPE, borrower.address);
  if ((await pool.safetyFund()) < sf0) throw new Error("backstop drew on the safety fund");
  console.log(`   keeper backstop after ${Math.round((Date.now() - t4) / 1000)}s: keeper paid ${ethers.formatUnits(k0 - (await usdc.balanceOf(keeperAddr)), 6)} tUSDC of its own, safety fund untouched, borrower debt left ${ethers.formatUnits(left, 6)}`);

  await (await pool.connect(lender).setMarket(d.tHYPE, 7500, 8000, 7000, 8500, u(50000, 6))).wait();
  for (const s of [lender, borrower]) await (await pool.connect(s).repay(d.tHYPE, ethers.MaxUint256, s.address)).wait();
  console.log(`   market restored, both positions repaid. Vault assets ${ethers.formatUnits(await pool.totalAssets(), 6)} tUSDC`);
}
main().catch((e) => { console.error(e); process.exit(1); });
