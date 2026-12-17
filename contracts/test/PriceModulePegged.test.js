const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };

describe("PriceModule pegged stablecoins", () => {
  let owner, keeper, other, usdc, usdt, kntq, pm, ufeed, kfeed, Feed;

  const sign = async (token, usd) => {
    const ts = await time.latest();
    const price = u(usd);
    const inner = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["string", "uint256", "address", "address", "uint256", "uint64"],
        ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts]
      )
    );
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const kcfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 200, feed: kfeed.target, feedMaxAge: 22_200, ...o });

  beforeEach(async () => {
    [owner, keeper, other] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    Feed = await ethers.getContractFactory("MockFeed");
    usdc = await T.deploy("USD Coin", "USDC", 6);
    usdt = await T.deploy("Tether", "USDT", 6);
    kntq = await T.deploy("Kinetiq", "KNTQ", 18);
    ufeed = await Feed.deploy(8, f8(1));
    kfeed = await Feed.deploy(8, f8(0.3));
    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    await pm.configureToken(kntq.target, kcfg());
  });

  it("prices a pegged token at exactly $1 with no other source", async () => {
    await pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0);
    expect(await pm.pegged(usdc.target)).to.equal(true);
    expect(await pm.isEnabled(usdc.target)).to.equal(true);
    expect(await pm.decimalsOf(usdc.target)).to.equal(6);
    const [a, b] = await pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE);
    expect(a).to.equal(u(1));
    expect(b).to.equal(u(1));
  });

  it("prices a collateral against a pegged loan token, F divided by the USD token's answer", async () => {
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    const [pk, pu] = await pm.getPrices(kntq.target, usdc.target, await sign(kntq.target, "0.3"), NO_PRICE);
    expect(pu).to.equal(u(1));
    expect(pk).to.equal(u("0.3"));
    // USDC at $0.99: F of KNTQ is 0.3 / 0.99 in USDC
    await ufeed.set(f8(0.99));
    expect(await pm.feedPrice(kntq.target)).to.equal((u("0.3") * 10n ** 18n) / u("0.99"));
  });

  it("depeg breaker stops reads but not liquidations once the feed moves past the band", async () => {
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200); // 1%
    await ufeed.set(f8(0.991)); // 0.9% below $1: still fine
    expect((await pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE))[0]).to.equal(u(1));
    await ufeed.set(f8(0.98)); // 2% below $1
    await expect(pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "Depegged");
    await ufeed.set(f8(1.02)); // above the peg also trips it
    await expect(pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "Depegged");
    // a liquidation reads it at $1
    await pm.setUsdToken(usdc.target);
    const [, pb] = await pm.getLiquidationPrices(kntq.target, usdc.target, await sign(kntq.target, "0.3"), NO_PRICE);
    expect(pb).to.equal(u(1));
    // a feed with no fresh answer stops reads too
    await ufeed.setAt(f8(1), (await time.latest()) - 8 * 3600);
    await expect(pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleFeed");
  });

  it("configureToken and disableToken clear the peg", async () => {
    await pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0);
    const live = kcfg({ decimals: 6, maxDeviationBps: 100, feed: ufeed.target });
    // ZC-M-21: a pegged token is not turned into a market-priced one under the contracts that hold it as $1
    await expect(pm.configureToken(usdc.target, live)).to.be.revertedWithCustomError(pm, "BadConfig");
    await pm.disableToken(usdc.target);
    await pm.configureToken(usdc.target, live);
    expect(await pm.pegged(usdc.target)).to.equal(false);
    await expect(pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "NotEnoughSources");
    // ZC-L-21: and a live market-priced token is not turned into a pegged one
    await expect(pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    await pm.disableToken(usdc.target);
    await pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0);
    await pm.disableToken(usdc.target);
    expect(await pm.pegged(usdc.target)).to.equal(false);
    await expect(pm.getPrices(usdc.target, usdc.target, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(pm, "TokenNotEnabled");
  });

  it("the USD token keeps a feed, and disabling it clears usdToken", async () => {
    await pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0);
    await expect(pm.setUsdToken(usdc.target)).to.be.revertedWithCustomError(pm, "BadConfig"); // no feed
    await expect(pm.setUsdToken(kntq.target)).to.be.revertedWithCustomError(pm, "BadConfig"); // not pegged
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await expect(pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    expect(await pm.feedPrice(kntq.target)).to.equal(u("0.3"));
    await pm.disableToken(usdc.target);
    expect(await pm.usdToken()).to.equal(ethers.ZeroAddress);
    expect(await pm.feedPrice(kntq.target)).to.equal(0n); // no F without a USD token
  });

  it("rejects bad peg configs and non-owners", async () => {
    await expect(pm.configurePegged(ethers.ZeroAddress, 0, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    await expect(pm.configurePegged(usdc.target, 6, 0, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    await expect(pm.configurePegged(usdc.target, 6, 501, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig");
    await expect(pm.configurePegged(usdc.target, 6, 100, ufeed.target, 0)).to.be.revertedWithCustomError(pm, "BadConfig"); // feed with no age
    await expect(pm.configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 600)).to.be.revertedWithCustomError(pm, "BadConfig"); // age with no feed
    await expect(pm.configurePegged(usdc.target, 18, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig"); // wrong decimals
    await expect(pm.configurePegged(kntq.target, 18, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "BadConfig"); // listed, not pegged
    const neg = await Feed.deploy(8, -1n);
    await expect(pm.configurePegged(usdt.target, 6, 100, neg.target, 25_200)).to.be.revertedWithCustomError(pm, "BadConfig");
    await expect(pm.connect(other).configurePegged(usdc.target, 6, 100, ethers.ZeroAddress, 0)).to.be.revertedWithCustomError(pm, "OwnableUnauthorizedAccount");
  });
});
