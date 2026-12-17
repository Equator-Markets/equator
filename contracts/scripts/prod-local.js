// The production deploy and its smoke test on a plain local chain, for machines that cannot reach Elysium.
// Stand-in tokens and pools are planted at the Elysium addresses, with the ticks and observation counts the
// real pools had on 2 December 2026, so deploy-production.js and production-smoke.js run unchanged.
//   LOCAL_ELYSIUM=1 npx hardhat run scripts/prod-local.js
// The real rehearsal is still prod-dryrun.js on a fork of Elysium (the keeper service runs it with PROD_DRYRUN=1).
global.__EQ_NO_AUTORUN = true;
const fs = require("fs");
const path = require("path");
const { ethers, network, artifacts } = require("hardhat");

const A = {
  USDC: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
  WHYPE: "0xba876237b0f021a6c6d852d6c26e107997cc5e81",
  KNTQ: "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0",
  MONTRA: "0x063f7cc5339f92a5fd7baf3d22233044fda1f327",
  WHYPE_TWAP: "0x97796d80b6a1db78632f7451196b04f307329eb6",
  KNTQ_TWAP: "0x4d5cca6bf05af4fd6c59714b2f7caa6dbfeeca79",
  MONTRA_TWAP: "0xfaaf52394737a2cca1853798e5641a6d8e7e4d92",
};
// the RedStone push feeds deploy-production.js reads (8 decimals, as the real ones)
const FEEDS = {
  USDC: ["0x2FbeCf9CbaE5eD176751671669d28970E17F884F", 100_010_000n], // $1.0001
  HYPE: ["0xC77ebe5af6Dc3f5183f26779aE25124393963Aa7", 6_620_000_000n], // $66.20
  KNTQ: ["0x42b86EB78E7c7cCc78068Ebcc148328b59B71ba2", 24_800_000n], // $0.248
};

async function main() {
  if (process.env.LOCAL_ELYSIUM !== "1" || network.name !== "hardhat") throw new Error("set LOCAL_ELYSIUM=1 and use the hardhat network");
  const plant = async (address, name) => {
    await network.provider.send("hardhat_setCode", [address, (await artifacts.readArtifact(name)).deployedBytecode]);
    return ethers.getContractAt(name, address);
  };
  for (const [k, d] of [["USDC", 6], ["WHYPE", 18], ["KNTQ", 18], ["MONTRA", 18]]) await (await plant(A[k], "PlantedToken")).init(d);
  // token0 is the lower address, as in a real pool: USDC/WHYPE, USDC/KNTQ, MONTRA/WHYPE
  await (await plant(A.WHYPE_TWAP, "PlantedV3Pool")).init(A.USDC, A.WHYPE, 234381, 2400); // WHYPE about $66
  await (await plant(A.KNTQ_TWAP, "PlantedV3Pool")).init(A.USDC, A.KNTQ, 290312, 900); // KNTQ about $0.25
  await (await plant(A.MONTRA_TWAP, "PlantedV3Pool")).init(A.MONTRA, A.WHYPE, -79796, 1000); // MONTRA about $0.023
  await (await ethers.getContractAt("PlantedToken", A.USDC)).mint(A.WHYPE_TWAP, 1_000_000n * 10n ** 6n); // the smoke test's USDC
  for (const [address, answer] of Object.values(FEEDS)) await (await plant(address, "PlantedFeed")).init(8, answer);

  const [, keeper, owner, fees] = await ethers.getSigners();
  Object.assign(process.env, { PRODUCTION: "1", OWNER: owner.address, KEEPER: keeper.address, FEE_RECIPIENT: fees.address, FORK_URL: "local" });
  const file = path.join(__dirname, "..", "deployments", "production.json");
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  try {
    await require("./deploy-production.js")();
    await require("./production-smoke.js")();
    const montra = await ethers.getContractAt("PlantedV3Pool", A.MONTRA_TWAP);
    if (Number(await montra.cardinalityNext()) !== 3600) throw new Error("the MONTRA pool's observations were not grown to 3600");
    console.log("LOCAL REHEARSAL OK");
  } finally {
    // the deploy writes deployments/production.json: put the real one back
    if (before) fs.writeFileSync(file, before);
    else fs.rmSync(file, { force: true });
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
