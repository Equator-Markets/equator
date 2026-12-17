// Runs real loans against the testnet deployment while the keeper is running:
//   1. standard loan: borrow offer, lender takes it, borrower repays
//   2. counter-offer: lender counters, borrower accepts, repays
//   (A threshold loan that opens at its level is now refused by the contract; tests/EquatorCredit.test.js
//    covers that, and the rehearsal scenario checks it on chain.)
//   npx hardhat run scripts/testnet-scenario.js --network elysiumTestnet
const { ethers } = require("hardhat");
const d = require("../deployments/" + (process.env.DEPLOYMENT_FILE || "testnet.json"));

const u = (n, dec = 18) => ethers.parseUnits(String(n), dec);
const hypeMark = async () => {
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
  const [meta, ctxs] = await r.json();
  return Number(ctxs[meta.universe.findIndex((a) => a.name === "HYPE")].markPx);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NONE = { price: 0, timestamp: 0, signature: "0x" }; // standard loans read no price

async function main() {
  const [lender, borrower] = await ethers.getSigners();
  const credit = await ethers.getContractAt("EquatorCredit", d.credit);
  const usdc = await ethers.getContractAt("MockERC20", d.tUSDC);
  const hype = await ethers.getContractAt("MockERC20", d.tHYPE);
  for (const s of [lender, borrower]) {
    await (await usdc.connect(s).mint(s.address, u(100000, 6))).wait();
    await (await hype.connect(s).mint(s.address, u(10000))).wait();
    await (await usdc.connect(s).approve(d.credit, ethers.MaxUint256)).wait();
    await (await hype.connect(s).approve(d.credit, ethers.MaxUint256)).wait();
  }
  const exp = () => Math.floor(Date.now() / 1000) + 3600;
  const terms = (o) => ({ loanToken: d.tUSDC, collToken: d.tHYPE, aprBps: 12000, duration: 30 * 86400, thresholdBps: 0, bonusBps: 0, ...o });
  const lastLoan = async () => await credit.loanCount();
  const status = async (id) => ["None", "Active", "Repaid", "Defaulted", "Liquidated"][Number((await credit.getLoan(id)).status)];

  const px = await hypeMark();
  console.log("HYPE mark", px);

  // 1. standard
  await (await credit.connect(borrower).createOffer(false, terms({ principal: u(1000, 6), collateral: u((2000 / px).toFixed(6)) }), ethers.ZeroAddress, exp(), false)).wait();
  await (await credit.connect(lender).take(await credit.offerCount(), u(1000, 6), NONE, NONE)).wait();
  let id = await lastLoan();
  await (await credit.connect(borrower).repay(id)).wait();
  console.log(`1. standard loan ${id}: ${await status(id)}`);

  // 2. counter
  await (await credit.connect(borrower).createOffer(false, terms({ principal: u(2000, 6), collateral: u((4000 / px).toFixed(6)) }), ethers.ZeroAddress, exp(), false)).wait();
  const oid = await credit.offerCount();
  await (await credit.connect(lender).proposeCounter(oid, terms({ principal: u(1500, 6), collateral: u((4000 / px).toFixed(6)), aprBps: 15000 }), exp())).wait();
  await (await credit.connect(borrower).acceptCounter(await credit.counterCount(), NONE, NONE)).wait();
  id = await lastLoan();
  await (await credit.connect(borrower).repay(id)).wait();
  console.log(`2. countered loan ${id}: ${await status(id)}`);

}
main().catch((e) => { console.error(e); process.exit(1); });
