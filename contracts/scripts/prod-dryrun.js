// Production deploy + smoke test in one hardhat process, so both run on the same local fork.
//   FORK_URL=<elysium rpc> PRODUCTION=1 OWNER=.. KEEPER=<hardhat #1> FEE_RECIPIENT=.. npx hardhat run scripts/prod-dryrun.js --network hardhat
// The deploy writes deployments/production.json and the smoke test reads it. The file as it was is put back at the
// end. The real deploy that follows records the set it replaces from that file, and a rehearsal's contracts exist
// on the fork only: left in place, they were recorded as the replaced set and the real one was lost.
global.__EQ_NO_AUTORUN = true;
const fs = require("fs");
const path = require("path");
const deploy = require("./deploy-production.js");
const smoke = require("./production-smoke.js");
const file = path.join(__dirname, "..", "deployments", "production.json");
const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
const restore = () => (before ? fs.writeFileSync(file, before) : fs.rmSync(file, { force: true }));
deploy()
  .then(smoke)
  .then(restore, (e) => {
    restore();
    console.error(e);
    process.exit(1);
  });
