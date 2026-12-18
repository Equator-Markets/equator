// The owner's page is a static, pinned file, not a page of the keeper host (audit L-06). Run with: npm test (in keeper).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { buildPage } from "../owner/build.mjs";
import { timelockCalls } from "./own.mjs";

const at = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const template = fs.readFileSync(at("../owner/own.template.html"), "utf8");
const file = JSON.parse(fs.readFileSync(at("../contracts/deployments/production.json"), "utf8"));
const wrapper = fs.readFileSync(at("./testnet-run.mjs"), "utf8");

test("the committed owner page is what the build makes from production.json", () => {
  assert.equal(fs.readFileSync(at("../owner/equator-owner.html"), "utf8"), buildPage(template, file), "run node owner/build.mjs and commit owner/equator-owner.html");
});

test("the page's script is pinned by its hash, and the page lists the live set", () => {
  const html = buildPage(template, file);
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const hash = crypto.createHash("sha256").update(script, "utf8").digest("base64");
  assert.match(html, new RegExp(`script-src 'sha256-${hash.replace(/[+/]/g, "\\$&")}'`));
  assert.match(html, /default-src 'none'/);
  for (const a of [file.credit, file.pool, file.priceModule]) assert.ok(html.includes(a), a);
});

test("the page sends only acceptOwnership() and pause(), and only to the addresses built into it", () => {
  assert.match(template, /if \(!ALLOWED\.get\(String\(to\)\.toLowerCase\(\)\)\?\.has\(data\)\) throw/);
  const sels = [...template.matchAll(/send\([^,]+, (SEL\.\w+)\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(sels)].sort(), ["SEL.accept", "SEL.pause"]);
});

test("a page built from a file that is not a mainnet deployment is refused", () => {
  assert.throws(() => buildPage(template, { ...file, chainId: 99801 }), /not record a mainnet deployment/);
});

test("the keeper host serves no owner page and reads no page template", () => {
  assert.doesNotMatch(wrapper, /own\.html|renderOwn/);
  assert.match(wrapper, /route === "\/own"\) \{[\s\S]*?writeHead\(410/);
});

// Fix review of audit 3: the OwnerTimelock owns the four contracts, and the owner accepts the timelock alone.
const TL = "0x00000000000000000000000000000000000071Fe";
const withTl = { ...file, timelock: TL, keeperTokens: [{ address: file.tokens.WHYPE, hl: "HYPE", market: "perp" }, { address: file.tokens.USDC, hl: "USDC", market: "usd" }] };
const pageOf = (html) => JSON.parse(/const PAGE = Object\.freeze\((.*)\);/.exec(html)[1]);

test("with a timelock the page accepts the timelock alone, and lists the four as the set it owns", () => {
  const page = pageOf(buildPage(template, withTl));
  assert.deepEqual(page.contracts, { Timelock: TL });
  assert.deepEqual(page.set, { PriceModule: file.priceModule, Credit: file.credit, Pool: file.pool, OTC: file.otc });
  assert.equal(page.timelock, TL);
  // without one the page is as before: the three are accepted directly, and there are no timelock calls (the
  // committed production.json names a timelock since the 18 December deployment, so it is taken out here)
  const { timelock: _tl, ...noTimelock } = file;
  const before = pageOf(buildPage(template, noTimelock));
  assert.deepEqual(Object.keys(before.contracts), ["PriceModule", "Credit", "Pool"]);
  assert.equal(before.timelock, undefined);
  assert.equal(before.calls, undefined);
});

test("the timelock calls on the page are instant(target, data) on the timelock, and decode to what their names say", () => {
  const calls = pageOf(buildPage(template, withTl)).calls;
  const tl = new ethers.Interface(["function instant(address target, bytes data)"]);
  const inner = new ethers.Interface(["function pause()", "function unpause()", "function setLiquidationsPaused(address,bool)", "function setFeedOff(address,bool)", "function setRouteB(address,bool)", "function setKeeperAlone(address,bool)"]);
  const seen = calls.map((c) => {
    assert.equal(c.to, TL);
    const [target, data] = tl.decodeFunctionData("instant", c.data);
    const p = inner.parseTransaction({ data });
    return `${c.name} => ${target.toLowerCase()} ${p.name}(${p.args.map((a) => String(a).toLowerCase()).join(",")})`;
  });
  const w = file.tokens.WHYPE.toLowerCase(), lc = (a) => a.toLowerCase();
  assert.deepEqual(seen, [
    `Pause the Pool => ${lc(file.pool)} pause()`,
    `Pause the Credit => ${lc(file.credit)} pause()`,
    `Pause the OTC => ${lc(file.otc)} pause()`,
    `Unpause the Pool => ${lc(file.pool)} unpause()`,
    `Unpause the Credit => ${lc(file.credit)} unpause()`,
    `Unpause the OTC => ${lc(file.otc)} unpause()`,
    `WHYPE: pause Pool liquidations => ${lc(file.pool)} setLiquidationsPaused(${w},true)`,
    `WHYPE: resume Pool liquidations => ${lc(file.pool)} setLiquidationsPaused(${w},false)`,
    `WHYPE: feed off (ignore RedStone, price by the keeper alone) => ${lc(file.priceModule)} setFeedOff(${w},true)`,
    `WHYPE: feed on again => ${lc(file.priceModule)} setFeedOff(${w},false)`,
    `WHYPE: route B off => ${lc(file.priceModule)} setRouteB(${w},false)`,
    `WHYPE: route B on => ${lc(file.priceModule)} setRouteB(${w},true)`,
    `WHYPE: "K alone" off => ${lc(file.priceModule)} setKeeperAlone(${w},false)`,
    `WHYPE: "K alone" on => ${lc(file.priceModule)} setKeeperAlone(${w},true)`,
  ]);
  // USDC (the pegged token) and a token the keeper does not price get no switches; no timelock, no calls
  assert.ok(!calls.some((c) => /USDC|KNTQ|MONTRA/.test(c.name)));
  assert.deepEqual(timelockCalls({ timelock: null, set: {}, tokens: {} }), []);
});

test("the page lists the timelock calls and sends none of them", () => {
  // the only sends in the script are still acceptOwnership() and pause(), and the timelock is allowed acceptOwnership() alone
  assert.match(template, /for \(const a of Object\.values\(C\)\) ALLOWED\.set\(a\.toLowerCase\(\), new Set\(\[SEL\.accept\]\)\)/);
  assert.doesNotMatch(template, /send\([^)]*c\.data/);
  assert.match(template, /is owned by \$\{s\.owner \|\| "nobody this page could read"\}, not by the timelock/);
});
