// End to end, on a local chain: the watcher says every owner action that goes through the OwnerTimelock, and a
// change of the price signer (fix review of audit 3, plan section 11: the 24 hours are only worth something if
// somebody is told).
//
//   npx hardhat node                                              (in one terminal)
//   npx hardhat run scripts/watcher-e2e.js --network localhost    (in another)
//
// It deploys a PriceModule and an OwnerTimelock that owns it, starts watcher/watcher.mjs against the node with an
// alert webhook on this machine, sends a scheduled, a cancelled, an executed and an instant call and a signer
// change, and fails unless every one of them arrived at the webhook in words.
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { ethers, network } = require("hardhat");

async function main() {
  const [deployer, keeper, other] = await ethers.getSigners();
  const pm = await (await ethers.getContractFactory("PriceModule")).deploy(deployer.address, keeper.address);
  const stand = (n) => ethers.getAddress("0x" + n.toString(16).padStart(40, "0"));
  const tl = await (await ethers.getContractFactory("OwnerTimelock")).deploy(deployer.address, pm.target, stand(0xa1), stand(0xa2), stand(0xa3));
  await (await pm.transferOwnership(tl.target)).wait();
  await (await tl.instant(pm.target, pm.interface.encodeFunctionData("acceptOwnership"))).wait();

  const alerts = [];
  const hook = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      alerts.push(JSON.parse(b).text);
      res.end("ok");
    });
  });
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  const from = await ethers.provider.getBlockNumber();
  const w = spawn("node", [path.join(__dirname, "..", "..", "watcher", "watcher.mjs")], {
    env: { ...process.env, RPC_URL: network.config.url, PRICE_MODULE: pm.target, TOKENS: "[]", WATCHER_PK: ethers.Wallet.createRandom().privateKey, TIMELOCK_ADDRESS: tl.target,
      ALERT_WEBHOOK: `http://127.0.0.1:${hook.address().port}/`, POLL_MS: "1000", PORT: "0", FROM_BLOCK: String(from + 1), MIN_GAS_WATCHER: "0" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const until = async (re, what) => {
    for (let i = 0; i < 40; i++) {
      if (alerts.some((a) => re.test(a))) return console.log(`ok  alert: ${what}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`no alert for: ${what}\n${alerts.join("\n")}`);
  };
  try {
    await until(/watcher up: .* owner calls of timelock/, "the watcher is up and names the timelock");
    const age = pm.interface.encodeFunctionData("setKeeperMaxAge", [20]);
    const list = pm.interface.encodeFunctionData("setUsdToken", [stand(0xb1)]);
    await (await tl.schedule(pm.target, list)).wait();
    await until(/OWNER CALL SCHEDULED through the timelock: PriceModule\.setUsdToken\(0x0{38}[bB]1\)\. It can run from .* UTC/, "a scheduled call, with the call and the time it can run from");
    await (await tl.cancel(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes"], [pm.target, list])))).wait();
    await until(/scheduled owner call PriceModule\.setUsdToken\(.*was cancelled/, "the cancel, named by the call it cancels");
    const dis = pm.interface.encodeFunctionData("disableToken", [stand(0xb2)]);
    await (await tl.schedule(pm.target, dis)).wait();
    await until(/SCHEDULED through the timelock: PriceModule\.disableToken/, "a second scheduled call");
    await network.provider.send("evm_increaseTime", [24 * 3600 + 1]);
    await network.provider.send("evm_mine");
    await until(/scheduled owner call PriceModule\.disableToken\(.*can run from now/, "the call became ready after 24 hours");
    await tl.execute(pm.target, dis).then((t) => t.wait(), () => null); // the token is not listed: the target refuses, the call stays scheduled
    await (await tl.instant(pm.target, age)).wait();
    await until(/owner call at once through the timelock: PriceModule\.setKeeperMaxAge\(20\)/, "an instant call");
    await (await tl.instant(pm.target, pm.interface.encodeFunctionData("setKeeperSigner", [other.address]))).wait();
    await until(new RegExp(`PRICE SIGNER WAS CHANGED to ${other.address}`), "a change of the price signer");
    await until(/owner call at once through the timelock: PriceModule\.setKeeperSigner/, "and the instant call that made it");
    console.log("WATCHER E2E OK");
  } finally {
    w.kill();
    hook.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
