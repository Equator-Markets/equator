// Force a Credit repay() into Elysium through its delayed inbox, for a borrower whose loan would otherwise
// default while the sequencer is down (audit 3 M-03, contracts/README.md "A default after a sequencer outage").
//
// What it does:
//   1. Reads the loan, the loan token and the borrower's allowance from Elysium (or from LOAN_TOKEN / AMOUNT /
//      NONCE when Elysium's RPC is down too).
//   2. Signs, with the borrower's key, an `approve(Credit, amount)` when the allowance is short, then `repay(loanId)`,
//      as Elysium transactions with consecutive nonces.
//   3. Sends each one to Elysium's Inbox on the parent chain (HyperEVM) with `sendL2Message(0x04 ‖ signed tx)`.
//      The sequencer includes them as soon as it is back. If it stays down past the force-inclusion window, anyone
//      can call `forceInclusion` on the SequencerInbox (the Arbitrum SDK's `InboxTools.forceInclude()` does this).
//
// Usage (from contracts/):
//   BORROWER_PK=0x… LOAN_ID=12 PARENT_RPC=https://rpc.hyperliquid.xyz/evm INBOX=0x… node scripts/forced-repay.js
// Optional: ELYSIUM_RPC (default https://rpc.elysium.kinetiq.xyz), CREDIT (default from deployments/production.json),
//           LOAN_TOKEN, AMOUNT (loan-token units), NONCE, MAX_FEE_GWEI (default 1), DRY_RUN=1 (sign, don't send).
// INBOX is Elysium's Inbox contract on HyperEVM, listed with the chain's rollup contracts by its operator.
// The amount is what repay() pulls: the principal plus the loan's fixed interest (interestDue).
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const CHAIN_ID = 99901n;
const L2_MSG_SIGNED_TX = "0x04";

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === "") throw new Error(`set ${k}`);
  return v;
};

async function main() {
  const pk = env("BORROWER_PK");
  const loanId = BigInt(env("LOAN_ID"));
  const parent = new ethers.JsonRpcProvider(env("PARENT_RPC"));
  const inbox = new ethers.Contract(env("INBOX"), ["function sendL2Message(bytes messageData) returns (uint256)"], new ethers.Wallet(pk, parent));
  let credit = process.env.CREDIT;
  if (!credit) {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "production.json"), "utf8"));
    credit = d.credit;
  }
  const wallet = new ethers.Wallet(pk);
  const C = new ethers.Interface(["function repay(uint256 loanId)"]);
  const E = new ethers.Interface(["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"]);

  // what we can read from Elysium, if it answers
  let token = process.env.LOAN_TOKEN, amount = process.env.AMOUNT && BigInt(process.env.AMOUNT), nonce = process.env.NONCE && Number(process.env.NONCE);
  let allowance = 0n;
  const l2 = new ethers.JsonRpcProvider(process.env.ELYSIUM_RPC || "https://rpc.elysium.kinetiq.xyz");
  try {
    const c = new ethers.Contract(credit, [
      "function getLoan(uint256 loanId) view returns (tuple(address borrower, address lender, uint64 start, uint8 status, tuple(address loanToken, address collToken, uint256 principal, uint256 collateral, uint32 aprBps, uint32 duration, uint16 thresholdBps, uint16 bonusBps) t))",
      "function interestDue(uint256 loanId) view returns (uint256)",
    ], l2);
    const L = await c.getLoan(loanId);
    if (L.borrower.toLowerCase() !== wallet.address.toLowerCase()) throw new Error(`loan ${loanId} is not this key's loan`);
    if (amount === undefined) amount = L.t.principal + (await c.interestDue(loanId));
    if (!token) token = L.t.loanToken;
    if (nonce === undefined) nonce = await l2.getTransactionCount(wallet.address, "pending");
    allowance = await new ethers.Contract(token, ["function allowance(address,address) view returns (uint256)"], l2).allowance(wallet.address, credit);
  } catch (e) {
    if (String(e.message).includes("is not this key's loan")) throw e;
    if (token === undefined || amount === undefined || nonce === undefined) {
      throw new Error(`Elysium did not answer (${e.shortMessage || e.message}); set LOAN_TOKEN, AMOUNT and NONCE`);
    }
  }

  const fee = ethers.parseUnits(process.env.MAX_FEE_GWEI || "1", "gwei");
  const base = { chainId: CHAIN_ID, type: 2, maxFeePerGas: fee, maxPriorityFeePerGas: 0n, value: 0n };
  const txs = [];
  if (allowance < amount) {
    txs.push({ ...base, nonce: nonce++, to: token, gasLimit: 120_000n, data: E.encodeFunctionData("approve", [credit, amount]) });
  }
  txs.push({ ...base, nonce: nonce++, to: credit, gasLimit: 600_000n, data: C.encodeFunctionData("repay", [loanId]) });

  for (const tx of txs) {
    const signed = await wallet.signTransaction(tx);
    const msg = ethers.concat([L2_MSG_SIGNED_TX, signed]);
    const what = tx.to === credit ? `repay(${loanId})` : `approve(Credit, ${amount})`;
    console.log(`${what}: Elysium nonce ${tx.nonce}, hash ${ethers.keccak256(signed)}`);
    if (process.env.DRY_RUN) continue;
    const sent = await inbox.sendL2Message(msg);
    const r = await sent.wait();
    console.log(`  enqueued on the parent chain in ${r.hash} (block ${r.blockNumber})`);
  }
  if (!process.env.DRY_RUN) {
    console.log("Both are in the delayed inbox. They land when the sequencer is back, or after the force-inclusion window via SequencerInbox.forceInclusion.");
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
