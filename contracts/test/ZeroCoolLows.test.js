// Regression tests for the low findings of the Zero Cool audit fixed with the mediums. The PriceModule ones
// (L-16, L-20, L-21, I-30) sit next to the tests they change in EquatorPool, EquatorCredit and AuditFixes.
const { expect } = require("chai");
const { ethers } = require("hardhat");

const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);

describe("Zero Cool audit: low findings", () => {
  const setup = async () => {
    const [owner, keeper, feeTo] = await ethers.getSigners();
    const Feed = await ethers.getContractFactory("MockFeed");
    const usdc = await (await ethers.getContractFactory("MockERC20")).deploy("USD Coin", "USDC", 6);
    const tok = await (await ethers.getContractFactory("PlantedToken")).deploy();
    await tok.init(18);
    const ufeed = await Feed.deploy(8, f8(1));
    const tfeed = await Feed.deploy(8, f8(2));
    const pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    const cfg = (d) => ({ enabled: true, keeper: true, decimals: d, maxDeviationBps: 300, feed: tfeed.target, feedMaxAge: 22_200 });
    return { owner, keeper, feeTo, usdc, tok, pm, cfg };
  };

  it("L-19: the Pool scales a market by PriceModule's decimals, not a live decimals() the issuer can change", async () => {
    const { owner, keeper, feeTo, usdc, tok, pm, cfg } = await setup();
    await pm.configureToken(tok.target, cfg(18));
    const pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(tok.target, 7500, 8000, 7000, 8500, 500, 1_000_000n);
    expect((await pool.markets(tok.target)).decimals).to.equal(18n);
    // the issuer switches to 6 decimals; the owner later changes a cap: the market keeps PriceModule's scale
    await tok.init(6);
    await pool.setMarket(tok.target, 7500, 8000, 7000, 8500, 500, 2_000_000n);
    expect((await pool.markets(tok.target)).decimals).to.equal(18n);
    expect(await pm.decimalsOf(tok.target)).to.equal(18n);
    // and PriceModule refuses to take the new decimals for a listed token
    await expect(pm.configureToken(tok.target, cfg(6))).to.be.revertedWithCustomError(pm, "BadConfig");
  });

  it("L-19: a disable and a new listing can't bring a collateral token back at other decimals", async () => {
    const { tok, pm, cfg } = await setup();
    await pm.configureToken(tok.target, cfg(18));
    await tok.init(6);
    await pm.disableToken(tok.target);
    // the Pool would still scale the market at 18 decimals: the new listing is refused
    await expect(pm.configureToken(tok.target, cfg(6))).to.be.revertedWithCustomError(pm, "BadConfig");
    // back at its first decimals it lists again
    await tok.init(18);
    await pm.configureToken(tok.target, cfg(18));
  });

  it("L-21: the owner states a stablecoin's decimals, and they hold for good", async () => {
    const [owner, keeper] = await ethers.getSigners();
    const pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    const t = await (await ethers.getContractFactory("PlantedToken")).deploy();
    await t.init(18); // the issuer reports a wrong value at the first listing
    await expect(pm.configurePegged(t.target, 6, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    await t.init(6);
    await pm.configurePegged(t.target, 6, 100, ethers.ZeroAddress, 0);
    // the issuer changes them, the owner re-runs at the new live value, even after a disable: refused
    await t.init(18);
    await pm.disableToken(t.target);
    await expect(pm.configurePegged(t.target, 18, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
  });
});
