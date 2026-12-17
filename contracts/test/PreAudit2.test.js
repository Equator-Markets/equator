// The second pre-audit of 13 December 2026 (credit-contracts @ 3f46ed9). Its findings carry letters:
//  (audit 3: the M-D, M-J and N-11 tests and the pool-history test of M-C are removed with the pool code they covered)
//  - M-D: the keeper-free route compares its readings with the liquidation band, not the narrower band of opens;
//  - M-J: a chained token's TWAP reads both legs over the token's own window;
//  - N-11 (the last check of 14 December, on a6509c7): that window is at most the 30 minutes every listed pool holds;
//  - M-C: configureToken on a listed token is not a keeper heartbeat, and a pool is listed with 30 minutes of history;
//  - M-A: a payout parked on an unreadable balance keeps no cash that was not seen;
//  - M-M: Credit lets a send through that debits it less than the amount;
//  - M-U: impairMarket books a market whose collateral's balance can't be read any more;
//  - M-Q: OTC counts what it owes per token: no new escrow into a short token, no send that takes more than its amount;
//  - M-R: OTC refuses a wallet that delegates to code (EIP-7702) as the buy token.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const u = (n, d = 18) => ethers.parseUnits(String(n), d);
const f8 = (usd) => ethers.parseUnits(Number(usd).toFixed(8), 8); // a RedStone answer, 8 decimals
const DAY = 86400;
const NO_PRICE = { price: 0, timestamp: 0, signature: "0x" };
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("Second pre-audit: PriceModule, Credit and the Pool", () => {
  let pm, pool, credit, hype, usdc, owner, lp, bob, carol, liq, keeper, feeTo, lender, hfeed, ufeed;
  let T, P;

  const sign = async (token, usd, ts) => {
    ts = ts ?? (await time.latest());
    const price = u(usd);
    const inner = ethers.keccak256(
      coder.encode(["string", "uint256", "address", "address", "uint256", "uint64"], ["EQUATOR_PRICE_V1", 31337, pm.target, token, price, ts])
    );
    return { price, timestamp: ts, signature: await keeper.signMessage(ethers.getBytes(inner)) };
  };
  const terms = (o) => ({ loanToken: usdc.target, collToken: hype.target, principal: u(1_000, 6), collateral: u(40), aprBps: 0, duration: 30 * DAY, thresholdBps: 0, bonusBps: 0, ...o });
  const exp = async () => (await time.latest()) + 3600;
  const cfg = (o) => ({ enabled: true, keeper: true, decimals: 18, maxDeviationBps: 150, feed: ethers.ZeroAddress, feedMaxAge: 0, twapPeriod: 600, quoteDecimals: 6, ...o });
  const fund = async (token, signers, amount) => {
    for (const s of signers) {
      await token.mint(s.address, amount);
      for (const c of [pool, credit]) await token.connect(s).approve(c.target, ethers.MaxUint256);
    }
  };
  /** No heartbeat for KEEPER_SILENCE, the route armed, ARM_DELAY passed, the arm kept alive (audit 3: 3 + 2 minutes). */
  const silence = async (token = hype) => {
    await time.increase(3 * 60 + 1);
    await pm.connect(liq).armFallback(token.target);
    await time.increase(2 * 60);
    await pm.connect(liq).armFallback(token.target);
  };
  const route = (token = hype) => pm.getLiquidationPrices(token.target, usdc.target, NO_PRICE, NO_PRICE);

  beforeEach(async () => {
    [owner, lp, bob, carol, liq, keeper, feeTo, lender] = await ethers.getSigners();
    T = await ethers.getContractFactory("MockERC20");
    P = await ethers.getContractFactory("MockV3Pool");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    hfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
    ufeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(1));

    pm = await (await ethers.getContractFactory("PriceModule")).deploy(owner.address, keeper.address);
    await pm.configurePegged(usdc.target, 6, 100, ufeed.target, 25_200);
    await pm.setUsdToken(usdc.target);
    await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
    await pm.setRouteB(hype.target, true);
    await pm.setKeeperAlone(hype.target, true);

    pool = await (await ethers.getContractFactory("EquatorPool")).deploy(usdc.target, pm.target, owner.address, feeTo.address, keeper.address);
    await pool.setMarket(hype.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));

    credit = await (await ethers.getContractFactory("EquatorCredit")).deploy(owner.address, pm.target);
    await credit.setAllowedTokens([hype.target, usdc.target], true);
    await credit.setThresholdToken(hype.target, 9000);
    await credit.setCaps(usdc.target, u(10_000, 6), u(50_000, 6));

    await fund(usdc, [lp, bob, carol, liq, lender], u(10_000_000, 6));
    await fund(hype, [lp, bob, carol, liq, lender], u(1_000_000));
    await pool.connect(lp).deposit(u(100_000, 6), lp.address);
  });

  describe("M-C: configureToken on a listed token is not a keeper heartbeat", () => {
    it("a re-configuration during a keeper outage leaves the route open and the silence counted from the last heartbeat", async () => {
      await pm.heartbeat(hype.target, await sign(hype.target, 50));
      const alive = await pm.lastKeeperAlive(hype.target);
      await silence(); // the keeper is silent
      await hfeed.set(f8(43)); // the market fell 14%: RedStone pushes after the arm
      expect((await route())[0]).to.be.closeTo(u(43), u(0.01));

      // the owner configures the token again, as it would to add a feed or widen a band
      await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
      // the three switches are kept: only their own setters change them (plan v7, change 2)
      expect(await pm.routeB(hype.target)).to.equal(true);
      expect(await pm.keeperAlone(hype.target)).to.equal(true);
      expect(await pm.lastKeeperAlive(hype.target)).to.equal(alive);
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      expect((await route())[0]).to.be.closeTo(u(43), u(0.01));
    });

    it("a new listing still starts with a heartbeat, and so does one after disableToken", async () => {
      const kntq = await T.deploy("Kinetiq", "KNTQ", 18);
      const kfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(0.25));
      await pm.configureToken(kntq.target, cfg({ feed: kfeed.target, feedMaxAge: 22_200, maxDeviationBps: 300 }));
      // the heartbeat is the listing's own block: read its time before the next transaction mines another block
      const listedAt = BigInt(await time.latest());
      await pm.setRouteB(kntq.target, true);
      expect(await pm.lastKeeperAlive(kntq.target)).to.equal(listedAt);
      await expect(pm.armFallback(kntq.target)).to.be.revertedWithCustomError(pm, "BadConfig");

      await pm.heartbeat(hype.target, await sign(hype.target, 50));
      await silence();
      expect(await pm.fallbackAllowed(hype.target)).to.equal(true);
      await pm.disableToken(hype.target);
      await pm.configureToken(hype.target, cfg({ feed: hfeed.target, feedMaxAge: 22_200 }));
      expect(await pm.lastKeeperAlive(hype.target)).to.equal(BigInt(await time.latest()));
      expect(await pm.fallbackAllowed(hype.target)).to.equal(false);
      await expect(pm.armFallback(hype.target)).to.be.revertedWithCustomError(pm, "BadConfig");
    });
  });

  describe("M-A: a payout parked on an unreadable balance keeps no cash that was not seen", () => {
    // Before, such a payout was kept for its claim in full. Cash kept with none seen behind it let that claim
    // leave on the cash kept for another one (ZC-M-05, L-27).
    let X;
    beforeEach(async () => {
      X = await (await ethers.getContractFactory("BlindToken")).deploy();
      await credit.setAllowedTokens([X.target], true);
      await fund(X, [bob, carol, liq], u(10_000, 6));
      // loan 1: bob borrows 1,000 USDC from the lender on 2,000 X
      await credit.connect(lender).createOffer(true, terms({ collToken: X.target, collateral: u(2_000, 6) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).take(1, u(1_000, 6), NO_PRICE, NO_PRICE);
      // loan 2: liq borrows 1,000 X from carol on 40 WHYPE
      await credit.connect(carol).createOffer(true, terms({ loanToken: X.target, principal: u(1_000, 6) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(liq).take(2, u(1_000, 6), NO_PRICE, NO_PRICE);
      // liq repays while the issuer has carol frozen: her 1,000 X park, and the cash liq brought is kept for her
      await X.freeze(carol.address, true);
      await credit.connect(liq).repay(2);
      await X.freeze(carol.address, false);
      expect(await credit.reserved(X.target)).to.equal(u(1_000, 6));
      // the issuer takes 2,000 X back from Credit: it holds 1,000 against 3,000 owed
      await X.claw(credit.target, u(2_000, 6));
    });

    it("the claim parked blind can't leave on the cash kept for another claim", async () => {
      await X.set(true, false, false); // balanceOf too heavy for the limited read of a payout
      await credit.connect(bob).repay(1);
      await X.set(false, false, false);
      expect(await credit.claimable(bob.address, X.target)).to.equal(u(2_000, 6));
      expect(await credit.reservedOf(bob.address, X.target)).to.equal(0n);
      expect(await credit.reserved(X.target)).to.equal(u(1_000, 6)); // carol's, and the 1,000 held is behind it
      await expect(credit.connect(bob).withdrawClaimableTo(X.target, bob.address, u(1_000, 6))).to.be.revertedWithCustomError(credit, "Short");
      const before = await X.balanceOf(carol.address);
      await credit.connect(carol).withdrawClaimable(X.target);
      expect((await X.balanceOf(carol.address)) - before).to.equal(u(1_000, 6));
    });
  });

  describe("M-M: Credit lets a send through that debits it less than the amount", () => {
    // The Pool has done so since ZC-M-07. Credit asked for the exact amount, so a token that starts to pay its
    // sender on a transfer locked every escrow and claim in it, with no way out.
    it("escrow leaves in a token that pays its sender on a transfer", async () => {
      const Y = await (await ethers.getContractFactory("YieldOnSendToken")).deploy();
      await credit.setAllowedTokens([Y.target], true);
      await fund(Y, [lender, bob], u(10_000));
      await credit.connect(lender).createOffer(true, terms({ loanToken: Y.target, principal: u(1_000) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).createOffer(false, terms({ collToken: Y.target, collateral: u(100) }), ethers.ZeroAddress, await exp(), false);
      await Y.setYield(1); // from now on every send debits the sender 1 unit less
      const l0 = await Y.balanceOf(lender.address);
      await credit.connect(lender).cancelOffer(1);
      expect((await Y.balanceOf(lender.address)) - l0).to.equal(u(1_000));
      const b0 = await Y.balanceOf(bob.address);
      await credit.connect(bob).cancelOffer(2);
      expect((await Y.balanceOf(bob.address)) - b0).to.equal(u(100));
      expect(await Y.balanceOf(credit.target)).to.equal(2n); // the token's own gift stays, owed to nobody
      expect(await credit.owed(Y.target)).to.equal(0n);
    });

    it("a send that takes more than the amount, or moves nothing, is still refused", async () => {
      const tax = await (await ethers.getContractFactory("SendTaxToken")).deploy();
      const stuck = await (await ethers.getContractFactory("NoSendToken")).deploy();
      await credit.setAllowedTokens([tax.target, stuck.target], true);
      await fund(tax, [lender], u(10_000));
      await fund(stuck, [lender], u(10_000));
      await fund(tax, [bob], u(10_000));
      await credit.connect(lender).createOffer(true, terms({ loanToken: tax.target, principal: u(1_000) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(bob).createOffer(true, terms({ loanToken: tax.target, principal: u(1_000) }), ethers.ZeroAddress, await exp(), false);
      await credit.connect(lender).createOffer(true, terms({ loanToken: stuck.target, principal: u(1_000) }), ethers.ZeroAddress, await exp(), false);
      await tax.setTax(100); // the 1% on top would come out of bob's escrow
      await expect(credit.connect(lender).cancelOffer(1)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
      await stuck.setStuck(true);
      await expect(credit.connect(lender).cancelOffer(3)).to.be.revertedWithCustomError(credit, "UnsupportedToken");
      // everybody leaves once the token behaves again
      await tax.setTax(0);
      await stuck.setStuck(false);
      for (const [who, id] of [[lender, 1], [bob, 2], [lender, 3]]) await credit.connect(who).cancelOffer(id);
      expect(await tax.balanceOf(credit.target)).to.equal(0n);
      expect(await stuck.balanceOf(credit.target)).to.equal(0n);
    });
  });

  describe("M-U: impairMarket books a market whose collateral's balance can't be read any more", () => {
    it("a token whose balanceOf and transfer revert: the loss is booked, where the call reverted before", async () => {
      const B = await (await ethers.getContractFactory("BrickToken")).deploy();
      const bfeed = await (await ethers.getContractFactory("MockFeed")).deploy(8, f8(50));
      await pm.configureToken(B.target, cfg({ feed: bfeed.target, feedMaxAge: 22_200 }));
      await pool.setMarket(B.target, 7500, 8000, 7000, 8500, 500, u(1_000_000, 6));
      await pool.connect(lp).deposit(u(100_000, 6), lp.address); // fills the new market too
      await B.mint(bob.address, u(100));
      await B.connect(bob).approve(pool.target, ethers.MaxUint256);
      await pool.connect(bob).supplyCollateral(B.target, u(100), bob.address);
      await pool.connect(bob).borrow(B.target, u(3_500, 6), bob.address, await sign(B.target, 50), NO_PRICE);
      // a token that works can't be impaired
      await expect(pool.impairMarket(B.target)).to.be.revertedWithCustomError(pool, "BadConfig");

      await B.setBricked(true);
      const assets = await pool.totalAssets();
      await expect(pool.impairMarket(B.target)).to.emit(pool, "Impaired");
      expect(await pool.impaired(B.target)).to.equal(true);
      expect(assets - (await pool.totalAssets())).to.be.closeTo(u(3_500, 6), u(1, 6));
    });
  });
});

describe("Second pre-audit: OTC", () => {
  let otc, hype, usdc, owner, maker, maker2, taker, exp;

  beforeEach(async () => {
    [owner, maker, maker2, taker] = await ethers.getSigners();
    const T = await ethers.getContractFactory("MockERC20");
    hype = await T.deploy("Wrapped HYPE", "WHYPE", 18);
    usdc = await T.deploy("USD Coin", "USDC", 6);
    otc = await (await ethers.getContractFactory("EquatorOTC")).deploy(owner.address);
    await otc.setAllowedTokens([hype.target, usdc.target], true);
    for (const s of [maker, maker2, taker]) {
      await hype.mint(s.address, u(1_000));
      await usdc.mint(s.address, u(100_000, 6));
      await hype.connect(s).approve(otc.target, ethers.MaxUint256);
      await usdc.connect(s).approve(otc.target, ethers.MaxUint256);
    }
    exp = (await time.latest()) + 3600;
  });
  const give = async (token, signers, amount) => {
    for (const s of signers) {
      await token.mint(s.address, amount);
      await token.connect(s).approve(otc.target, ethers.MaxUint256);
    }
  };

  describe("M-Q: one user's exit is never paid from another user's escrow", () => {
    it("counts what it owes through every flow, and ends at nothing", async () => {
      await otc.setFee(50, owner.address);
      await otc.connect(maker).createOffer(hype.target, u(100), usdc.target, u(5_000, 6), ethers.ZeroAddress, exp, true);
      expect(await otc.owed(hype.target)).to.equal(u(100));
      await otc.connect(taker).fill(1, u(40));
      expect(await otc.owed(hype.target)).to.equal(u(60));
      expect(await otc.owed(usdc.target)).to.equal(0n); // paid on to the maker and the fee recipient in the fill
      await otc.connect(taker).proposeCounter(1, u(60), u(2_900, 6), exp);
      await otc.connect(maker2).proposeCounter(1, u(60), u(2_800, 6), exp);
      expect(await otc.owed(usdc.target)).to.equal(u(5_700, 6));
      await otc.connect(maker2).fill(1, u(30)); // the first counter now settles on the 30 that are left
      await otc.connect(maker).acceptCounter(1);
      await otc.connect(maker2).withdrawCounter(2);
      for (const t of [hype, usdc]) {
        expect(await otc.owed(t.target)).to.equal(0n);
        expect(await t.balanceOf(otc.target)).to.equal(0n);
      }
    });

    it("a token that starts taxing sends: a fill no longer pays its tax from another maker's escrow", async () => {
      const tax = await (await ethers.getContractFactory("SendTaxToken")).deploy();
      await otc.setAllowedTokens([tax.target], true); // listed before it starts taxing
      await give(tax, [maker, maker2], u(100));
      await otc.connect(maker).createOffer(tax.target, u(100), usdc.target, u(100, 6), ethers.ZeroAddress, exp, true);
      await otc.connect(maker2).createOffer(tax.target, u(100), usdc.target, u(100, 6), ethers.ZeroAddress, exp, true);
      await tax.setTax(100); // 1%, paid by the sender on top
      // before: the fill sent 100 and 101 left, so the second maker's escrow was 1 short and could not leave
      await expect(otc.connect(taker).fill(1, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // a cancel closes the offer and parks the refund whole (fix review ZC-M-29): the send that would take the
      // tax from the second maker is undone, so nothing leaves
      await expect(otc.connect(maker).cancel(1)).to.emit(otc, "Parked").withArgs(maker.address, tax.target, u(100));
      expect((await otc.getOffer(1)).open).to.equal(false);
      expect(await tax.balanceOf(otc.target)).to.equal(u(200));
      await expect(otc.connect(maker).withdrawClaimable(tax.target, maker.address, u(100))).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // the tax is off again: everybody leaves whole
      await tax.setTax(0);
      await otc.connect(maker).withdrawClaimable(tax.target, maker.address, u(100));
      await otc.connect(maker2).cancel(2);
      expect(await tax.balanceOf(maker.address)).to.equal(u(100));
      expect(await tax.balanceOf(maker2.address)).to.equal(u(100));
    });

    it("a token that was clawed back takes no new escrow until the balance covers what is owed", async () => {
      const claw = await (await ethers.getContractFactory("ClawbackToken")).deploy("Regulated USD", "rUSD", 6);
      await otc.setAllowedTokens([claw.target], true);
      await give(claw, [maker, maker2, taker], u(1_000, 6));
      await otc.connect(maker).createOffer(claw.target, u(100, 6), hype.target, u(2), ethers.ZeroAddress, exp, true);
      await otc.connect(maker2).createOffer(hype.target, u(2), claw.target, u(100, 6), ethers.ZeroAddress, exp, true);
      await claw.claw(otc.target, u(50, 6)); // OTC holds 50 against the 100 it owes the first maker
      // before: this escrow was accepted, and the first maker's cancel was then paid from it
      await expect(otc.connect(maker2).createOffer(claw.target, u(100, 6), hype.target, u(2), ethers.ZeroAddress, exp, true))
        .to.be.revertedWithCustomError(otc, "Short").withArgs(claw.target);
      await expect(otc.connect(taker).proposeCounter(2, u(2), u(90, 6), exp)).to.be.revertedWithCustomError(otc, "Short");
      // a fill that pays in the token is not new escrow: it goes on to the maker in the same call
      await otc.connect(taker).fill(2, u(2));
      expect(await claw.balanceOf(otc.target)).to.equal(u(50, 6));
      // somebody makes the balance whole: new escrow is taken again, and the first maker leaves in full
      await claw.connect(taker).transfer(otc.target, u(50, 6));
      await otc.connect(maker2).createOffer(claw.target, u(100, 6), hype.target, u(2), ethers.ZeroAddress, exp, true);
      const before = await claw.balanceOf(maker.address);
      await otc.connect(maker).cancel(1);
      expect((await claw.balanceOf(maker.address)) - before).to.equal(u(100, 6));
      expect(await claw.balanceOf(otc.target)).to.equal(u(100, 6)); // the new offer's escrow, untouched
    });
  });

  describe("M-R: a wallet that delegates to code is not a buy token", () => {
    it("refused at createOffer, where it passed the code check and its holder could turn it into a fake token later", async () => {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const wallet = ethers.Wallet.createRandom().connect(ethers.provider);
      const sponsor = ethers.Wallet.createRandom().connect(ethers.provider);
      for (const w of [wallet, sponsor]) await network.provider.send("hardhat_setBalance", [w.address, "0x56BC75E2D63100000"]);
      const inert = await (await ethers.getContractFactory("InertAccount")).deploy();
      const fake = await (await ethers.getContractFactory("FakeToken")).deploy();
      const delegate = async (to) => {
        const auth = await wallet.authorize({ address: to, nonce: await ethers.provider.getTransactionCount(wallet.address), chainId });
        await (await sponsor.sendTransaction({ type: 4, to: sponsor.address, authorizationList: [auth], gasLimit: 200_000 })).wait();
      };
      const offer = (buyToken) => otc.connect(maker).createOffer(hype.target, u(100), buyToken, u(5_000), ethers.ZeroAddress, exp, true);

      await delegate(inert.target);
      expect(ethers.dataLength(await ethers.provider.getCode(wallet.address))).to.equal(23); // 0xef0100 and the address
      // audit 3: never on the owner's list; listed by mistake, the code check still refuses it
      await expect(offer(wallet.address)).to.be.revertedWithCustomError(otc, "TokenNotAllowed");
      await otc.setAllowedTokens([wallet.address, fake.target], true);
      await expect(offer(wallet.address)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // whatever it points at, also a contract that would pass for a token
      await delegate(fake.target);
      await expect(offer(wallet.address)).to.be.revertedWithCustomError(otc, "UnsupportedToken");
      // the contract itself is a contract like any other: listed, it is the owner's trust decision
      await offer(fake.target);
      expect((await otc.getOffer(1)).open).to.equal(true);
    });
  });
});
