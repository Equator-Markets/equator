// Internal audit of 13 December 2026 (credit-contracts @ 37587e1): the fixes of A-2, A-3, A-7 and A-8.
// A-1 (a pool's observation history must be longer than the window read from it) is fixed in
// scripts/deploy-production.js and checked by scripts/prod-local.js.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("Internal audit, 13 December", () => {
  let pm, pool, credit, otc, hype, usdc, owner, lp, bob, carol, liq, keeper, feeTo, lender, hfeed, ufeed;
  let hypeUsd;

  const sign = async (token, usd, ts) => {
    ts = ts ?? (await time.latest());
    const price = u(usd);
    const inner = ethers.keccak256(
      coder.encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts])
    );
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const kh = (ts) => sign(hype.target, hypeUsd, ts);
  const terms = (o) => ({ loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 0, duration: 30 * DAY, thresholdBps: 0, bonusBps: 0, ...o });
  const exp = async () => (await time.latest()) + 3600;
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 0, twapPeriod: 600, quoteDecimals: 6, ...o });

  beforeEach(async () => {
    [owner, lp, bob, carol, liq, keeper, feeTo, lender] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    const P = await ethers.getContractFactory("MockV3Pool");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    hypeUsd = 50;

    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMinDebt(u(10, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    await credit.setMinPrincipal(usdc.target, u(10, 6));

    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([hype.target, usdc.target], true);

    for (const s of [lp, bob, carol, liq, lender]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await hype.mint(s.address, u(1_000_000));
      for (const c of [pool, credit, otc]) {
        await usdc.connect(s).approve(c.target, ethers.MaxUint256);
        await hype.connect(s).approve(c.target, ethers.MaxUint256);
      }
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  describe("A-2 (OTC): a dust fill can't break a whole-offer fill or void a counter", () => {
    // bob sells 100 HYPE for 5,000 USDC
    const offer = async (partial = true) => otc.connect(bob).createOffer(hype.target, u(100), usdc.target, u(5_000, 6), ethers.ZeroAddress, await exp(), partial);

    it("after a 1-wei fill, a fill for the whole offer takes what is left at the offer's price", async () => {
      await offer();
      await otc.connect(carol).fill(1, 1); // 1 wei of HYPE for 1 unit of USDC
      const left = u(100) - 1n;
      const h = await hype.balanceOf(liq.address);
      const c = await usdc.balanceOf(liq.address);
      const due = await otc.quote(1, left);
      // the taker who read "100 HYPE left" a moment ago
      await expect(otc.connect(liq).fill(1, u(100))).to.emit(otc, "OfferFilled").withArgs(1, liq.address, left, due, 0);
      expect((await hype.balanceOf(liq.address)) - h).to.equal(left);
      expect(c - (await usdc.balanceOf(liq.address))).to.equal(due);
      expect(due).to.equal(u(5_000, 6)); // 99.99… HYPE at 50 USDC, rounded up for the maker
      expect((await otc.getOffer(1)).open).to.equal(false);
      expect(await hype.balanceOf(otc.target)).to.equal(0n);
    });

    it("a fill above what is left reports and pays for what it took, not what it asked for", async () => {
      await offer();
      await otc.connect(carol).fill(1, u(40));
      expect(await otc.connect(liq).fill.staticCall(1, u(100))).to.equal(u(3_000, 6));
      const c = await usdc.balanceOf(liq.address);
      await expect(otc.connect(liq).fill(1, u(100))).to.emit(otc, "OfferFilled").withArgs(1, liq.address, u(60), u(3_000, 6), 0);
      expect(c - (await usdc.balanceOf(liq.address))).to.equal(u(3_000, 6));
    });

    it("an all-or-nothing offer still refuses a fill for more than the offer", async () => {
      await offer(false);
      await expect(otc.connect(liq).fill(1, u(100) + 1n)).to.be.revertedWithCustomError(otc, "TooMuch");
      await expect(otc.connect(liq).fill(1, u(50))).to.be.revertedWithCustomError(otc, "PartialNotAllowed");
      await otc.connect(liq).fill(1, u(100));
    });

    it("after a 1-wei fill, a counter for the whole offer is still accepted, on what is left", async () => {
      await offer();
      await otc.connect(lender).proposeCounter(1, u(100), u(4_900, 6), await exp()); // 49 USDC each
      await otc.connect(carol).fill(1, 1);
      const left = u(100) - 1n;
      const makerUsdc = await usdc.balanceOf(bob.address);
      const propUsdc = await usdc.balanceOf(lender.address);
      const propHype = await hype.balanceOf(lender.address);
      await expect(otc.connect(bob).acceptCounter(1)).to.emit(otc, "CounterAccepted").withArgs(1, 1, 0);
      // ceil(4,900 USDC x (100 HYPE - 1 wei) / 100 HYPE) = 4,900 USDC: the maker is never rounded down
      expect((await usdc.balanceOf(bob.address)) - makerUsdc).to.equal(u(4_900, 6));
      expect((await usdc.balanceOf(lender.address)) - propUsdc).to.equal(0n);
      expect((await hype.balanceOf(lender.address)) - propHype).to.equal(left);
      expect((await otc.getOffer(1)).open).to.equal(false);
      expect(await hype.balanceOf(otc.target)).to.equal(0n);
      expect(await usdc.balanceOf(otc.target)).to.equal(0n);
    });

    it("a counter for more than is left settles pro rata and hands the proposer the unused escrow, fee on what settled", async () => {
      await otc.setFee(50, feeTo.address); // 0.5%
      await offer();
      await otc.connect(lender).proposeCounter(1, u(100), u(4_900, 6), await exp());
      await otc.connect(carol).fill(1, u(40)); // 60 HYPE left
      const makerUsdc = await usdc.balanceOf(bob.address);
      const propUsdc = await usdc.balanceOf(lender.address);
      const propHype = await hype.balanceOf(lender.address);
      const feeUsdc = await usdc.balanceOf(feeTo.address);
      // 60 HYPE at 49 USDC = 2,940 USDC; 0.5% of it is the fee
      await expect(otc.connect(bob).acceptCounter(1)).to.emit(otc, "CounterAccepted").withArgs(1, 1, u(14.7, 6));
      expect((await usdc.balanceOf(bob.address)) - makerUsdc).to.equal(u(2_940, 6) - u(14.7, 6));
      expect((await usdc.balanceOf(feeTo.address)) - feeUsdc).to.equal(u(14.7, 6));
      expect((await usdc.balanceOf(lender.address)) - propUsdc).to.equal(u(1_960, 6)); // the unused escrow
      expect((await hype.balanceOf(lender.address)) - propHype).to.equal(u(60));
      // the counter records what settled, and can't be used or withdrawn again
      const c = await otc.getCounter(1);
      expect(c.sellAmount).to.equal(u(60));
      expect(c.buyAmount).to.equal(u(2_940, 6));
      expect(c.open).to.equal(false);
      await expect(otc.connect(lender).withdrawCounter(1)).to.be.revertedWithCustomError(otc, "NotOpen");
      expect(await hype.balanceOf(otc.target)).to.equal(0n);
      expect(await usdc.balanceOf(otc.target)).to.equal(0n);
    });

    it("a second counter on the same offer is untouched by the first one's settlement", async () => {
      await offer();
      await otc.connect(lender).proposeCounter(1, u(100), u(4_900, 6), await exp());
      await otc.connect(liq).proposeCounter(1, u(30), u(1_500, 6), await exp());
      await otc.connect(carol).fill(1, u(40));
      await otc.connect(bob).acceptCounter(2); // 30 of the 60 left
      await otc.connect(bob).acceptCounter(1); // the last 30, for 1,470; 3,430 goes back
      expect((await otc.getCounter(1)).buyAmount).to.equal(u(1_470, 6));
      expect(await hype.balanceOf(otc.target)).to.equal(0n);
      expect(await usdc.balanceOf(otc.target)).to.equal(0n);
    });
  });

  describe("A-3: relaying each new keeper price no longer makes other users' transactions revert", () => {
    it("Pool: a borrow and a withdrawal go through with a price signed before the newest one used", async () => {
      // carol's own small position, healthy: 10 USDC on 1 HYPE
      await pool.connect(carol).supplyCollateral(hype.target, u(1), carol.address);
      await pool.connect(carol).borrow(hype.target, u(10, 6), carol.address, await kh(), NO_PRICE);
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);

      // bob's app fetches the newest keeper price and bob confirms in his wallet
      const t = await time.latest();
      const bobsPrice = await kh(t);
      // 5 seconds later the keeper signs again; carol borrows a little more with it
      await time.setNextBlockTimestamp(t + 5);
      await pool.connect(carol).borrow(hype.target, u(1, 6), carol.address, await kh(t + 5), NO_PRICE);
      // bob's borrow lands a second later with a price that is 6 seconds old (opens accept 15 seconds)
      await time.setNextBlockTimestamp(t + 6);
      await pool.connect(bob).borrow(hype.target, u(1_000, 6), bob.address, bobsPrice, NO_PRICE);
      // the older price did not move the record back
      expect(await pool.lastKeeperTs(hype.target)).to.equal(BigInt(t + 5));
      // the same for bob taking collateral out while he has debt
      const t2 = await time.latest();
      const again = await kh(t2);
      await time.setNextBlockTimestamp(t2 + 5);
      await pool.connect(carol).borrow(hype.target, u(1, 6), carol.address, await kh(t2 + 5), NO_PRICE);
      await time.setNextBlockTimestamp(t2 + 6);
      await pool.connect(bob).withdrawCollateral(hype.target, u(1), bob.address, again, NO_PRICE);
    });

    it("Pool: a borrow with a price more than 15 seconds behind the newest is refused, by the Pool or by PriceModule", async () => {
      await pool.connect(carol).supplyCollateral(hype.target, u(1), carol.address);
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      const t = await time.latest();
      // the keeper's clock runs 10 seconds ahead of the chain's (PriceModule tolerates 15)
      await time.setNextBlockTimestamp(t + 1);
      await pool.connect(carol).borrow(hype.target, u(10, 6), carol.address, await kh(t + 11), NO_PRICE);
      // 16 seconds behind the newest: the Pool refuses it, though it is only 7 seconds old on the chain's clock
      await time.setNextBlockTimestamp(t + 2);
      await expect(pool.connect(bob).borrow(hype.target, u(1_000, 6), bob.address, await kh(t - 5), NO_PRICE)).to.be.revertedWithCustomError(pool, "OldKeeperPrice");
      // exactly 15 behind passes
      await time.setNextBlockTimestamp(t + 3);
      await pool.connect(bob).borrow(hype.target, u(1_000, 6), bob.address, await kh(t - 4), NO_PRICE);
      // and a price older than 15 seconds on the chain's clock is PriceModule's to refuse, as before
      await time.setNextBlockTimestamp(t + 30);
      await expect(pool.connect(bob).borrow(hype.target, u(100, 6), bob.address, await kh(t + 14), NO_PRICE)).to.be.revertedWithCustomError(pm, "StaleKeeperPrice");
    });

    it("Pool: a liquidation gets 10 s of room behind the newest price used, not more (audit 3 L-02)", async () => {
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(), NO_PRICE); // 74% at $50
      hypeUsd = 46; // 80.4%: liquidatable
      await hfeed.set(f8(46));
      const t = await time.latest();
      const older = await kh(t);
      const within = await kh(t + 3);
      await time.setNextBlockTimestamp(t + 13);
      await pool.connect(liq).liquidate(hype.target, bob.address, u(1, 6), await kh(t + 13), NO_PRICE);
      await time.setNextBlockTimestamp(t + 14);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, older, NO_PRICE)).to.be.revertedWithCustomError(pool, "OldKeeperPrice");
      await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, within, NO_PRICE);
    });

    it("Credit: a threshold loan opens with a price signed before the newest one used; its liquidation does not", async () => {
      const T = terms({ thresholdBps: 9000, bonusBps: 500 });
      await credit.connect(bob).createOffer(false, T, ethers.ZeroAddress, await exp(), false);
      await credit.connect(carol).createOffer(false, T, ethers.ZeroAddress, await exp(), false);
      const t = await time.latest();
      const older = await kh(t);
      await time.setNextBlockTimestamp(t + 5);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(t + 5), NO_PRICE);
      await time.setNextBlockTimestamp(t + 6);
      await credit.connect(lender).take(2, u(1_000, 6), older, NO_PRICE);
      expect(await credit.lastKeeperTs(hype.target)).to.equal(BigInt(t + 5));

      // 1,000 USDC on 40 HYPE with a 90% level: liquidatable under $27.78
      hypeUsd = 27;
      await hfeed.set(f8(27));
      const t2 = await time.latest();
      const stale = await kh(t2);
      await time.setNextBlockTimestamp(t2 + 11);
      await credit.connect(liq).liquidate(1, await kh(t2 + 11), NO_PRICE);
      // 11 seconds behind the newest used: past the 10 s of room a liquidation gets (audit 3 L-02)
      await time.setNextBlockTimestamp(t2 + 12);
      await expect(credit.connect(liq).liquidate(2, stale, NO_PRICE)).to.be.revertedWithCustomError(credit, "OldKeeperPrice");
      await credit.connect(liq).liquidate(2, await kh(t2 + 11), NO_PRICE);
    });
  });

  describe("A-7 (PriceModule): a feed read can't take the gas of the transaction that reads it", () => {
    it("a liquidation goes through at normal gas with a feed that burns all it is given (F then reads as invalid)", async () => {
      const feed = await (await ethers.getContractFactory("GasBurnFeed")).deploy(50n * 10n ** 8n);
      await pm.configureToken(hype.target, cfg({ feed: feed.target, feedMaxAge: 7 * 3600 }));
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      await pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(), NO_PRICE);
      // the market falls 8%; WHYPE's "K alone" is on, so it liquidates at K while the burning feed reads as no answer
      hypeUsd = 46;
      await feed.set(46n * 10n ** 8n);
      const gasOk = await pool.connect(liq).liquidate.estimateGas(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE);
      await feed.setBurn(true);
      const readGas = await pm.READ_GAS();
      const debt = (await pool.positions(hype.target, bob.address))[1];
      const tx = await pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE, { gasLimit: 2_000_000n });
      const used = (await tx.wait()).gasUsed;
      // each read of the feed costs at most READ_GAS now; before the fix this liquidation needed about 15.6M gas
      expect(used).to.be.lessThan(gasOk + 4n * readGas);
      expect((await pool.positions(hype.target, bob.address))[1]).to.be.lessThan(debt);
      console.log("        gas: normal", gasOk.toString(), "with a burning feed", used.toString());
    });

    it("a normal feed is read as before", async () => {
      const feed = await (await ethers.getContractFactory("GasBurnFeed")).deploy(50n * 10n ** 8n);
      await pm.configureToken(hype.target, cfg({ feed: feed.target, feedMaxAge: 7 * 3600 }));
      await pool.connect(bob).supplyCollateral(hype.target, u(100), bob.address);
      // the feed says $40: the collateral is valued at the lowest source, so 3,700 USDC is too much and 2,900 is not
      await feed.set(40n * 10n ** 8n);
      await expect(pool.connect(bob).borrow(hype.target, u(3_700, 6), bob.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "TooRisky");
      await pool.connect(bob).borrow(hype.target, u(2_900, 6), bob.address, await kh(), NO_PRICE);
    });
  });

  describe("A-8: owner settings that refuse a wrong value", () => {
    it("OTC does not take itself as fee recipient", async () => {
      await expect(otc.setFee(50, otc.target)).to.be.revertedWithCustomError(otc, "ZeroAddress");
      await expect(otc.setFee(50, ethers.ZeroAddress)).to.be.revertedWithCustomError(otc, "ZeroAddress");
      await otc.setFee(50, feeTo.address);
    });

    it("PriceModule does not take the zero address as keeper, at deployment or later", async () => {
      await expect(pm.setKeeperSigner(ethers.ZeroAddress)).to.be.revertedWithCustomError(pm, "BadConfig");
      const PM = await ethers.getContractFactory("PriceModule");
      await expect(PM.deploy(owner.address, ethers.ZeroAddress)).to.be.revertedWithCustomError(PM, "BadConfig");
      await pm.setKeeperSigner(carol.address);
      expect(await pm.keeperSigner()).to.equal(carol.address);
    });

    it("Credit bounds the minimum principal at 10 million whole tokens, in the token's own decimals", async () => {
      // 10 with 18 decimals for USDC (6 decimals) is 10 trillion USDC: refused
      await expect(credit.setMinPrincipal(usdc.target, u(10))).to.be.revertedWithCustomError(credit, "BadTerms");
      await expect(credit.setMinPrincipal(usdc.target, u(10_000_000, 6) + 1n)).to.be.revertedWithCustomError(credit, "BadTerms");
      await credit.setMinPrincipal(usdc.target, u(10_000_000, 6));
      await credit.setMinPrincipal(hype.target, u(20_000)); // a low-priced token with 18 decimals
      await credit.setMinPrincipal(usdc.target, 0); // no minimum is still allowed
      await credit.setMinPrincipal(usdc.target, u(10, 6));
      await credit.connect(bob).createOffer(false, terms({}), ethers.ZeroAddress, await exp(), false);
    });
  });
});
