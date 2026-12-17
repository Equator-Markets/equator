// Zero Cool M-03 / M-05, second half: a token balance that shrinks with no send (a clawback, a negative rebase, an
// upgrade) must not let new deposits pay for the shortfall. Credit keeps `owed` per token and the Pool compares its
// balance with each market's collateral; while short, new escrow / collateral / borrows are refused, and exits,
// repayments and liquidations keep working.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8);

describe("Zero Cool audit: shortfalls are never paid by new deposits", () => {
  let pm, pool, credit, hype, usdc, hfeed, ufeed, owner, lp, bob, liq, keeper, feeTo, lender, carol;
  let hypeUsd;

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
  const setHype = async (usd) => {
    hypeUsd = usd;
    await hfeed.set(f8(usd));
    await ufeed.set(f8(1));
  };
  const kh = () => sign(hype.target, hypeUsd);
  const terms = (o) => ({ loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 1_000, duration: 30 * DAY, thresholdBps: 0, bonusBps: 0, ...o });
  const exp = async () => (await time.latest()) + 3600;
  // Credit's books match its balances exactly (plain tokens, nothing parked)
  const square = async () => {
    for (const t of [hype, usdc]) expect(await credit.owed(t.target)).to.equal(await t.balanceOf(credit.target));
  };

  beforeEach(async () => {
    [owner, lp, bob, liq, keeper, feeTo, lender, carol] = await ethers.getSigners();
    const T = await ethers.getContractFactory("ClawbackToken");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));
    hypeUsd = 50;

    pm = await (await ethers.getContractFactory("PriceModuleMock")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, { enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: hfeed.target, feedMaxAge: 22_200 });

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
    await pool.setMinDebt(u(10, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));
    await credit.setInterestFee(1_000);
    await credit.setFee(100, feeTo.address);

    for (const s of [lp, bob, liq, keeper, lender, carol]) {
      await usdc.mint(s.address, u(10_000_000, 6));
      await hype.mint(s.address, u(1_000_000));
      for (const c of [pool, credit]) {
        await usdc.connect(s).approve(c.target, ethers.MaxUint256);
        await hype.connect(s).approve(c.target, ethers.MaxUint256);
      }
    }
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  describe("Credit: owed follows every flow exactly", () => {
    it("offers, a partial take, a counter, a cancel and a repayment", async () => {
      await credit.connect(lender).createOffer(true, terms({ principal: u(3_000, 6), collateral: u(120) }), ethers.ZeroAddress, await exp(), true);
      expect(await credit.owed(usdc.target)).to.equal(u(3_000, 6));
      await square();
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE); // 1,000 out, 40 HYPE in
      await square();
      await credit.connect(carol).proposeCounter(1, terms({ principal: u(1_000, 6), collateral: u(50) }), await exp());
      await square();
      await credit.connect(carol).withdrawCounter(1);
      await square();
      await credit.connect(carol).proposeCounter(1, terms({ principal: u(1_000, 6), collateral: u(50) }), await exp());
      await credit.connect(lender).acceptCounter(2, NO_PRICE, NO_PRICE);
      await square();
      await credit.connect(bob).repay(1);
      await square();
      await credit.connect(lender).cancelOffer(1);
      await credit.connect(carol).repay(2);
      await square();
      expect(await credit.owed(usdc.target)).to.equal(0n);
      expect(await credit.owed(hype.target)).to.equal(0n);
    });

    it("a borrow offer, a counter on it with a refund, a default and a matched pair", async () => {
      await credit.connect(bob).createOffer(false, terms({ collateral: u(60) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).proposeCounter(1, terms({ collateral: u(45) }), await exp());
      await square();
      await credit.connect(bob).acceptCounter(1, NO_PRICE, NO_PRICE); // 15 HYPE back to bob
      await square();
      await time.increase(32 * DAY);
      await credit.claimDefault(1); // the notice (ZC-M-03)
      await square();
      await time.increase(72 * 3600); // the 72 h notice (audit 3 M-03)
      await credit.claimDefault(1);
      await square();
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false);
      await credit.matchOffers(2, 3, NO_PRICE, NO_PRICE);
      await square();
      await credit.connect(bob).repay(2);
      await square();
      expect(await credit.owed(hype.target)).to.equal(0n);
    });

    it("a liquidation of a level loan", async () => {
      await credit.connect(bob).createOffer(false, terms({ collateral: u(25), thresholdBps: 9000, bonusBps: 500, aprBps: 0 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(1, u(1_000, 6), await kh(), NO_PRICE);
      await setHype(43);
      await credit.connect(liq).liquidate(1, await kh(), NO_PRICE);
      await square();
      expect(await credit.owed(hype.target)).to.equal(0n);
    });

    it("a parked payout stays owed until it is withdrawn", async () => {
      const B = await (await ethers.getContractFactory("BlocklistToken")).deploy();
      await credit.setAllowedTokens([B.target], true);
      await B.mint(lender.address, u(5_000, 6));
      await B.connect(lender).approve(credit.target, ethers.MaxUint256);
      await credit.connect(lender).createOffer(true, terms({ loanToken: B.target }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      await B.mint(bob.address, u(1_000, 6));
      await B.connect(bob).approve(credit.target, ethers.MaxUint256);
      await B.block_(lender.address);
      await credit.connect(bob).repay(1); // the lender's payout is parked
      const parked = await credit.claimable(lender.address, B.target);
      expect(parked).to.be.gt(0n);
      expect(await credit.owed(B.target)).to.equal(parked);
      await B.block_(ethers.ZeroAddress);
      await credit.connect(lender).withdrawClaimable(B.target);
      expect(await credit.owed(B.target)).to.equal(0n);
    });
  });

  describe("Credit: while short, no new escrow; everything else works", () => {
    beforeEach(async () => {
      // two makers escrow HYPE, then the issuer claws 10 HYPE back from Credit
      await credit.connect(bob).createOffer(false, terms({ collateral: u(40) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(carol).createOffer(false, terms({ collateral: u(40) }), ethers.ZeroAddress, await exp(), false);
      await hype.claw(credit.target, u(10));
    });

    it("a new offer, counter or take that escrows the short token is refused", async () => {
      await expect(credit.connect(liq).createOffer(false, terms(), ethers.ZeroAddress, await exp(), false))
        .to.be.revertedWithCustomError(credit, "Short").withArgs(hype.target);
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false);
      await expect(credit.connect(liq).take(3, u(1_000, 6), NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "Short");
      await expect(credit.connect(liq).proposeCounter(3, terms(), await exp())).to.be.revertedWithCustomError(credit, "Short");
      // the other token is not short: a lend offer in USDC was just posted
    });

    it("the first maker out still gets their escrow; the last one is short, not paid by anyone new", async () => {
      await credit.connect(bob).cancelOffer(1);
      await expect(credit.connect(carol).cancelOffer(2)).to.be.reverted; // 30 left for 40 owed
      // topping the balance back up (the owner, or the issuer returning it) makes it whole
      await hype.mint(credit.target, u(10));
      await credit.connect(carol).cancelOffer(2);
      expect(await credit.owed(hype.target)).to.equal(0n);
    });

    it("ZC-M-06: no loan opens on a collateral token that is short, by take, match or counter", async () => {
      // bob's and carol's borrow offers hold 100 HYPE of escrow, 10 of it clawed back
      await expect(credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE))
        .to.be.revertedWithCustomError(credit, "Short").withArgs(hype.target);
      await credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false);
      await expect(credit.matchOffers(3, 1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "Short").withArgs(hype.target);
      await credit.connect(lender).proposeCounter(1, terms({ collateral: u(30) }), await exp()); // escrows USDC, which is whole
      await expect(credit.connect(bob).acceptCounter(1, NO_PRICE, NO_PRICE)).to.be.revertedWithCustomError(credit, "Short").withArgs(hype.target);
      // made whole, the same take opens the loan
      await hype.mint(credit.target, u(10));
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      expect((await credit.getLoan(1)).status).to.equal(1n);
    });

    it("a repayment in a short loan token is never refused", async () => {
      await hype.mint(credit.target, u(10)); // the collateral token is whole again
      await credit.connect(lender).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      // another lender's USDC escrow, part of it clawed back: Credit is short of USDC
      await credit.connect(liq).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false);
      await usdc.claw(credit.target, u(1, 6));
      await expect(credit.connect(lender).createOffer(true, terms(), ethers.ZeroAddress, await exp(), false))
        .to.be.revertedWithCustomError(credit, "Short").withArgs(usdc.target);
      await credit.connect(bob).repay(1);
      expect((await credit.getLoan(1)).status).to.equal(2n); // Repaid
    });

    it("a liquidation in a short collateral token still pays out", async () => {
      await hype.mint(credit.target, u(10));
      await credit.connect(bob).cancelOffer(1);
      await credit.connect(carol).cancelOffer(2);
      await credit.connect(bob).createOffer(false, terms({ collateral: u(25), thresholdBps: 9000, bonusBps: 500, aprBps: 0 }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).take(3, u(1_000, 6), await kh(), NO_PRICE);
      await hype.claw(credit.target, u(1));
      await setHype(43);
      await expect(credit.connect(liq).liquidate(1, await kh(), NO_PRICE)).to.emit(credit, "LoanLiquidated");
    });
  });

  describe("Pool: while a market is short, no new collateral or borrows", () => {
    const open = async (who, coll, debt) => {
      await pool.connect(who).supplyCollateral(hype.target, coll, who.address);
      if (debt) await pool.connect(who).borrow(hype.target, debt, who.address, await kh(), NO_PRICE);
    };

    it("a clawback from the Pool stops supply and borrow in that market only", async () => {
      await open(bob, u(100), u(2_000, 6));
      await open(carol, u(100), 0n);
      await hype.claw(pool.target, u(5));
      await expect(pool.connect(liq).supplyCollateral(hype.target, u(1), liq.address)).to.be.revertedWithCustomError(pool, "Short");
      await expect(pool.connect(carol).borrow(hype.target, u(100, 6), carol.address, await kh(), NO_PRICE)).to.be.revertedWithCustomError(pool, "Short");
      // LPs are not blocked
      await pool.connect(lp).deposit(u(1_000, 6), lp.address);
    });

    it("withdrawals, repayments and liquidations still work while short", async () => {
      await open(bob, u(100), u(3_500, 6));
      await open(carol, u(100), 0n);
      await hype.claw(pool.target, u(5));
      await pool.connect(carol).withdrawCollateral(hype.target, u(100), carol.address, NO_PRICE, NO_PRICE);
      await pool.connect(bob).repay(hype.target, u(100, 6), bob.address);
      await setHype(42);
      await time.increase(1);
      await expect(pool.connect(liq).liquidate(hype.target, bob.address, ethers.MaxUint256, await kh(), NO_PRICE)).to.emit(pool, "Liquidated");
    });

    it("once the balance is back, the market opens again", async () => {
      await open(bob, u(100), 0n);
      await hype.claw(pool.target, u(5));
      await expect(pool.connect(liq).supplyCollateral(hype.target, u(1), liq.address)).to.be.revertedWithCustomError(pool, "Short");
      await hype.mint(pool.target, u(5));
      await pool.connect(liq).supplyCollateral(hype.target, u(1), liq.address);
    });
  });
});
