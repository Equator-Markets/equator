require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");
const path = require("path");

// The solc binary host is not reachable from every build machine, so use the solc-js build from npm.
subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
  if (args.solcVersion === "0.8.28") {
    return {
      compilerPath: path.join(__dirname, "node_modules", "solc", "soljson.js"),
      isSolcJs: true,
      version: args.solcVersion,
      longVersion: require("solc/package.json").version,
    };
  }
  return runSuper();
});

module.exports = {
  solidity: {
    compilers: [{ version: "0.8.28", settings: { optimizer: { enabled: true, runs: 500 }, evmVersion: "cancun" } }],
    // the Pool and Credit are close to the 24 KB code limit: fewer optimizer runs keep them under it with room for
    // a fix (smaller code, a little more gas)
    overrides: {
      "contracts/EquatorPool.sol": { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 1 }, evmVersion: "cancun" } },
      "contracts/EquatorCredit.sol": { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 1 }, evmVersion: "cancun" } },
    },
  },
  networks: {
    // like Elysium: several blocks may share a timestamp, so a fast local run does not drift ahead of the clock
    hardhat: {
      allowBlocksWithSameTimestamp: true,
      // FORK_URL=<elysium rpc> runs the production deploy against a local fork of Elysium mainnet
      ...(process.env.FORK_URL
        ? {
            chainId: 99901,
            // FORK_BLOCK pins the fork to one block (the newest by default)
            forking: { url: process.env.FORK_URL, ...(process.env.FORK_BLOCK ? { blockNumber: Number(process.env.FORK_BLOCK) } : {}) },
            chains: { 99901: { hardforkHistory: { cancun: 0 } } },
          }
        : {}),
      // LOCAL_ELYSIUM=1: Elysium's chain id on a plain local chain, for scripts/prod-local.js
      ...(process.env.LOCAL_ELYSIUM === "1" && !process.env.FORK_URL ? { chainId: 99901 } : {}),
    },
    elysium: {
      url: process.env.ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz",
      chainId: 99901,
      accounts: [process.env.DEPLOYER_PK, process.env.BORROWER_PK].filter(Boolean),
    },
    elysiumTestnet: {
      url: process.env.ELYSIUM_TESTNET_RPC_URL || "https://testnet-rpc.elysium.kinetiq.xyz",
      chainId: 99801,
      accounts: [process.env.DEPLOYER_PK, process.env.BORROWER_PK].filter(Boolean),
    },
  },
};
