// Creates throwaway testnet keys in contracts/.env.testnet (git-ignored). Testnet only.
const fs = require("fs");
const path = require("path");
const { Wallet } = require("ethers");
const file = path.join(__dirname, "..", ".env.testnet");
if (fs.existsSync(file)) {
  console.log(".env.testnet already exists, keeping it");
} else {
  const d = Wallet.createRandom(), b = Wallet.createRandom(), k = Wallet.createRandom();
  fs.writeFileSync(file, `DEPLOYER_PK=${d.privateKey}\nBORROWER_PK=${b.privateKey}\nKEEPER_PK=${k.privateKey}\n`, { mode: 0o600 });
}
const env = Object.fromEntries(fs.readFileSync(file, "utf8").trim().split("\n").map((l) => l.split("=")));
console.log("Fund these with testnet HYPE for gas:");
for (const [k, v] of Object.entries(env)) console.log(`  ${k.replace("_PK", "").toLowerCase().padEnd(9)} ${new Wallet(v).address}`);
