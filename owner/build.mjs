// Builds the owner's page (audit L-06): a static file the owner opens from their own disk, never a page served by the
// keeper host. It writes the live set, the contracts earlier deployments left behind and the owner's wallet from
// contracts/deployments/production.json into owner/own.template.html, pins the page's script by its SHA-256 in a
// Content-Security-Policy, writes owner/equator-owner.html and prints the file's SHA-256.
//
//   node owner/build.mjs           build (after every deploy, once production.json is committed)
//   node owner/build.mjs --check   exit 1 if the committed page is not what the build makes
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { oldContracts, expectedOwner, renderOwn, isAddr, timelockCalls } from "../keeper/own.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = JSON.parse(fs.readFileSync(path.join(here, "..", "contracts", "deployments", "production.json"), "utf8"));
const OUT = path.join(here, "equator-owner.html");

export function buildPage(template, file) {
  if (file.chainId !== 99901 || !isAddr(file.credit) || !isAddr(file.priceModule)) throw new Error("production.json does not record a mainnet deployment");
  // With an OwnerTimelock (fix review of audit 3) the four contracts are the timelock's, and the owner accepts one
  // contract: the timelock. The four are listed as its set, and the page reads that the timelock owns each.
  const tl = isAddr(file.timelock) ? file.timelock : null;
  const set = { PriceModule: file.priceModule, Credit: file.credit, ...(isAddr(file.pool) ? { Pool: file.pool } : {}), ...(tl && isAddr(file.otc) ? { OTC: file.otc } : {}) };
  const contracts = tl ? { Timelock: tl } : set;
  // the collateral tokens that have a price: the keeper's list, by symbol
  const priced = Object.fromEntries(Object.entries(file.tokens ?? {}).filter(([, a]) => (file.keeperTokens ?? []).some((k) => k?.market !== "usd" && String(k?.address ?? "").toLowerCase() === String(a).toLowerCase())));
  const { old, problems } = oldContracts({ file, running: { credit: file.credit, pool: file.pool, priceModule: file.priceModule } });
  // the owner the contracts were handed to (file.owner, e.g. the Safe), else the one the deploy named
  const page = { stage: null, owner: isAddr(file.owner) ? file.owner : expectedOwner({ file }), contracts, old, problems,
    ...(tl ? { timelock: tl, set, calls: timelockCalls({ timelock: tl, set: { priceModule: file.priceModule, pool: file.pool, credit: file.credit, otc: file.otc }, tokens: priced }) } : {}) };
  const html = renderOwn(template, page);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const hash = crypto.createHash("sha256").update(script, "utf8").digest("base64");
  const csp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
  return html.replace("__CSP__", csp);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const html = buildPage(fs.readFileSync(path.join(here, "own.template.html"), "utf8"), file);
  const sha = crypto.createHash("sha256").update(html).digest("hex");
  if (process.argv.includes("--check")) {
    const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, "utf8") === html;
    console.log(ok ? `owner/equator-owner.html is up to date (sha256 ${sha})` : "owner/equator-owner.html is out of date: run node owner/build.mjs and commit it");
    process.exit(ok ? 0 : 1);
  }
  fs.writeFileSync(OUT, html);
  console.log(`wrote owner/equator-owner.html\nsha256 ${sha}`);
}
