# Equator contracts

Five contracts on Elysium (chain id 99901): `PriceModule`, `EquatorPool`, `EquatorCredit`, `EquatorOTC`, and the `OwnerTimelock` that owns those four. None is upgradeable. The owner lists tokens, sets caps, bonuses and fees within fixed bounds, sets three switches per token in `PriceModule`, and can pause. Since the fix review of audit 3 every owner call goes through the timelock: a listing, a feed, a loan-to-value limit, a rate or a fee waits 24 hours and is public first, and only the stops are instant (see "The owner").

| Contract | What it does |
|---|---|
| `contracts/EquatorPool.sol` | Pooled USDC lending. Liquidity providers hold ERC-4626 vault shares. Each collateral token is its own isolated market with its own cap. |
| `contracts/EquatorCredit.sol` | Peer-to-peer loans with a fixed term, one lender and one borrower. A loan can have a liquidation level; it is then lent in a USD stablecoin. |
| `contracts/EquatorOTC.sol` | Peer-to-peer token swaps through an escrow. |
| `contracts/PriceModule.sol` | Prices for the Pool and for Credit loans with a liquidation level, from two sources: K, a price signed by the keeper, and F, the token's RedStone answer divided by USDC's. No contract reads a pool. |

## Build and test

```
cd contracts
npm ci
npx hardhat test
```

One test signs prices with the keeper's own code, so run `npm ci` in `keeper/` too before the tests.

The Pool and Credit are close to the 24,576 byte code limit. `hardhat.config.js` compiles them with one optimizer run to keep room under it, and a test (`Audit3V7.test.js`) fails the suite, and the `contracts` CI job, when any of the four contracts is over it.

## How a price is decided

Every price is USD per whole token. K is the keeper's signed price (the Hyperliquid mark for WHYPE). Since the fix review of audit 3 WHYPE is the only token with a price: KNTQ and MONTRA are not listed in `PriceModule`, are no Pool market and have no liquidation level in Credit (ZC-M-32, ZC-M-33). They are lent against in Credit without a liquidation level, and traded on the OTC. F is the token's RedStone answer divided by USDC's RedStone answer, so it is in USDC. F is valid while both answers are positive and younger than their `feedMaxAge`, a USD token is set, and the token's "feed off" switch is off.

- **Opening** (a borrow, a collateral withdrawal with debt, a Credit loan with a liquidation level). K at most 15 seconds old, and a valid F. The collateral is valued at min(K, F), and also under a newer keeper price that is already on chain. The debt side uses max(K, F). While F is invalid every open is refused with `StaleFeed`, for every token. That includes a Pool withdrawal from a position with debt. Repaying, and withdrawing after a full repay, always work. A refused open in that state is not a fault.
- **Liquidating, F valid.** Triggered at max(K, F) for the collateral, so neither source can liquidate alone, inside the band too. The Pool seizes at that one price. Credit counts what the lender is owed at the lower of K and F, but at no less than 95% of the higher one (`PAY_FLOOR_BPS`, a fixed 5%).
- **Liquidating, F invalid.** A token whose "K alone" switch is on (WHYPE) is liquidated at K alone. Any other token waits, with `StaleFeed`.
- **Without the keeper (route B).** Only for a token whose "route B" switch is on (WHYPE).
  - After 3 minutes with no keeper heartbeat (`KEEPER_SILENCE`) anyone can call `armFallback`. The watcher calls it then, and again every minute while the keeper stays silent.
  - The route opens 2 minutes after the arm (`ARM_DELAY`) and stays open while the latest call is at most 3 minutes old. A call when no arm is stored, or more than 3 minutes after the previous call, starts a new arm, and the 2 minutes run again. A chain stop longer than 3 minutes is such a gap (audit 3 M-12).
  - On the route the last token answer decides alone, for trigger and pay. It must be dated at or after the current arm, and can price it for up to 2 minutes (`ROUTE_B_MAX_AGE`; fix review ZC-M-36, was 10: after a rebound that RedStone has not pushed, the held answer prices the route only that long). Without such an answer, liquidations wait.
  - Any keeper price used by the Pool or Credit, and any heartbeat, clears the arm in the same transaction. A liquidation that leaves the route armed therefore used no keeper price: it was route B.
  - In Credit only the lender can liquidate without a keeper price (audit 3 M-19).
- **Pegged tokens** (USDC) are $1. With a feed, an answer outside the token's band of $1, or none fresh, stops every read of it except in a liquidation, which reads it at $1 (C-15). That is true for USDC's own price. USDC is also the USD token, and its answer divides every F: a missing or over-age USDC answer makes F invalid for every token, in liquidations and on route B too. WHYPE is then liquidated at K alone (its "K alone" is on), and route B cannot price (ZC-I-15).

The three switches per token are `routeB`, `keeperAlone` and `feedOff`. Only the owner sets them, each with its own setter and event. They default to off. `configureToken` and `disableToken` keep them. The deployment turns route B and "K alone" on for WHYPE.

`maxDeviationBps` has two meanings. For a token that is not pegged (WHYPE, 150 bps) it is the alert band, 1% to 5%, that the keeper's hold and the watcher's K–F alert use, and no price rule on chain reads it. For a pegged token with a feed (USDC, 200 bps) it is the depeg band, 1 to 500 bps with no floor, that `_peg()` applies to every read outside a liquidation: past it, opens revert `Depegged` (ZC-I-17).

## Trust model

- **The owner** of all four contracts is the `OwnerTimelock`, and the owner of the timelock is the team's Safe, `0xCA194075e37Dd89dab0ac11a7adc569cd05855Ec`, 3 of 4 signers. None of the contracts can be upgraded, and ownership can't be renounced. See "The owner" for what waits 24 hours and what is instant.
- **The owner can change a market's bonus between 5% and 10% while debt is open**, with 24 hours of notice. At once it sets the three switches per token and the caps, and can pause and stop a market's liquidations. The fees, the rate curve and the reserve move within their bounds, with 24 hours of notice.
- **The keeper** signs K and is trusted for it; F bounds it while F is valid.
- **RedStone.** Its feeds' ProxyAdmin owner can change them. Route B's dating rule relies on RedStone's relayer being the only party whose updates the adapter applies (checked on chain on 15 December 2026). If that changes, a caller could choose among packages up to 180 seconds old on route B.

## Waits

| Case | How long liquidations wait |
|---|---|
| A step fall, everything working | K's 15 s hold, then until RedStone has pushed |
| A move of over 30% in 2 minutes | About 2 minutes, while RedStone's outlier filter drops the moving sources |
| Keeper down, WHYPE | About 5 minutes (the watcher arms route B), then until RedStone's first push after the arm |
| WHYPE's K frozen | 7–8 minutes, then RedStone's first push after the arm |
| F invalid, WHYPE | None: it liquidates at K |
| Both relayers stopped in a fall, WHYPE | Until the Safe turns F off; at most 6 h 10 min |

## Accepted limits

Each item below is a decision, not an oversight. The code comments carry the same ids: `ZC-` for the Zero Cool audits, `audit 3` for Zero Cool's third report, `pre-audit N-` for the internal review of 13 December 2026, and `pre-audit M-` with a letter for the second review of that day.

### Liquidations wait for both sources in a fall (pre-audit N-01)

The trigger is max(K, F): a liquidation waits until the slower of the two has reached the level. In a step fall that is RedStone's next push, which comes on a 0.5% move. After a move of over 30% in 2 minutes RedStone's outlier filter can hold F for about 2 minutes. For WHYPE, F is a spot median and K the perp mark; in a crash the perp often trades under spot, so the wait is until spot reaches the level. Every market has a cap, and losses are taken by the safety fund first.

### A stopped feed holds liquidations until the Safe turns it off (pre-audit N-07, audit 3 M-27)

If both RedStone relayers stop during a fall, F stays high and max(K, F) holds liquidations of the token. The owner's lever is the token's "feed off" switch: it makes F invalid for that token, so WHYPE liquidates at K. Opens of that token stop. Without the Safe, F ages out after `feedMaxAge` (6 h 10 min for the deployment). The watcher alerts on a stuck F.

### The Pool seizes at max(K, F) (audit 3 M-10)

The Pool keeps one price. When F lags, a Pool liquidator or the keeper's backstop pays for the collateral at the higher price and overpays. A second pay price does not fit in the Pool's code size.

### Credit pays the lender at the lower of K and F, floored 5% under the trigger (audit 3 M-10, H-02, L-13)

When K and F are more than 5% apart the lender can receive less than debt plus bonus. Who can open that gap:

- A borrower can lift the mark of a token priced from a thin market before liquidating its own loan. The lender is protected up to a 5.26% lift. Beyond that it loses 1 − 1/(0.95 × lift): 4.3% for a 10% lift, on a loan at 88% LTV at F with an 80% level. The keeper's hold does not stop this: it holds only a read that is more than the band from the last signed price, and the last signed price follows every signed read, so a lift in steps under the band is signed at every read (ZC-I-18). In the deployed set this path is closed by the listing, not by the hold: KNTQ, the token it was found on, has no price, and WHYPE's mark is the Hyperliquid perp mark.
- While a token's "K alone" is on and its F is invalid, the keeper price alone triggers and pays, so both halves of M-10 return for that time.
- A lender who pushes K under F, on a loan already past its level at F, gains at most 5.3% more collateral (1 / 0.95).

### KNTQ and MONTRA have no price (fix review ZC-M-32, ZC-M-33)

KNTQ's RedStone answer is bounded by its pools and its Hyperliquid mark comes from a thin spot market, so both of its prices can be moved or can lag. Since the fix review of audit 3 Equator prices KNTQ nowhere, like MONTRA: it is not listed in `PriceModule`, is no Pool market, and has no liquidation level in Credit. A Fixed loan against KNTQ in Credit has no liquidation. The lender is covered by the collateral and the term only, and agrees to that when it funds the offer.

### Route B across a short stop (audit 3 M-12)

A chain stop shorter than 3 minutes leaves an armed route open, at an answer dated since the arm and under 2 minutes old (`ROUTE_B_MAX_AGE`). A route armed before a sequencer outage can be kept alive through the delayed inbox while its last answer is under 2 minutes old.

### The share price during a refused liquidation (audit 3 M-22, deferred)

While a position is past its level but its liquidation waits (one of the waits above), the Pool's share price does not count the loss it may take. A deposit made then can share in that loss, and a withdrawal made then can leave it to others. With pools out of the price rules, such waits are short and rare. Booking pending losses is new accounting code with its own risk, so it is deferred.

### An open can use a price up to 15 seconds old (pre-audit N-04)

F and the keeper's newest price on chain cap what an open is valued at. In the seconds before either has moved, an open still uses a keeper price up to 15 seconds old, signed just before a sudden fall. A shorter window would refuse every open whose transaction takes longer to land.

### A liquidation can use any keeper price that is still valid (ZC-L-05, pre-audit M-B, audit 3 L-02)

A liquidation accepts a keeper price up to `keeperMaxAge` old (15 seconds at the deployment; the owner can set 15 to 60), and up to 10 seconds older than the newest one a call of the same contract has used (`LIQ_LAG`; the Pool and Credit each keep their own record). A liquidator can therefore use a slightly older price after a newer one is on chain. Two rules bound that. On chain, a keeper price newer than the caller's that a heartbeat has already recorded bounds the collateral price of the liquidation, as it bounds an open (ZC-M-30). In the keeper, each liquidation of a pass takes the newest signature, and a refusal for the age of the price (`OldKeeperPrice`, `StaleKeeperPrice`) is tried again at once with a newer one and never puts the loan on back-off, so a caller who relays each new signature does not hold the keeper's queue back (ZC-M-09, ZC-M-37). `keeperMaxAge` is raised only in a calm market: raising it makes signatures that had expired usable again.

### A default after a sequencer outage (audit 3 M-03)

A lender can claim a default once the loan is past its grace period, and again `DEFAULT_NOTICE` (72 hours) after the first claim; `repay()` works until then. An attacker who holds the sequencer down so the borrower can't repay needs an outage of 72 hours past the grace end. In an outage the borrower can force `repay()` in through Elysium's delayed inbox, with an `approve` first when no allowance is set: `scripts/forced-repay.js` signs both and enqueues them (see the script's header).

### Credit: every loan token needs a smallest loan size, and a match is all or nothing (ZC-M-02, pre-audit N-06)

A take may not leave less than the smallest loan size in a lend offer. That size is a setting per loan token (`setMinPrincipal`) and is 0 until it is set, so every token that can be lent gets one when it is allowed. A borrow offer is matched in full or not at all, so that nobody can shrink someone else's loan. A real loan taken from the lend offer first can therefore make a waiting match revert. The borrower can take the lend offer directly, which settles on what is left.

### Credit: pause, caps and the interest fee (pre-audit N-08, N-09, N-10)

- While Credit is paused, loans with a liquidation level cannot be liquidated. Repaying, default claims, cancels and withdrawals always work. The Pool does liquidate while paused.
- The cap on loans with a liquidation level counts every such loan. One party with two addresses can fill it with its own money until the owner raises it.
- The interest fee is read when a loan is repaid, so a change applies to loans that are already open. It is at most 20% of the interest.

### Pool: an impairment is final, and recoveries go to the safety fund (ZC-M-38, ZC-M-33)

`impairMarket` books the loss of a market whose collateral the Pool can no longer deliver. The market is closed for good: there is no undo. What its borrowers repay later goes to the safety fund and not into the share price, so a deposit made after the write-off cannot take it. The liquidity providers who carried the loss are not paid back directly.

### Tokens that change how they transfer (pre-audit M-L, M-N, M-O, M-P, M-S, M-T)

The contracts ask a token for exact amounts on the way in and refuse a send that takes more than its amount. A token that changes how it transfers after it was listed therefore mostly stops the contract where it would otherwise take from other users. What is left is below. A token whose issuer can do any of this is listed as a market, or allowed in Credit, only as a decision.

- **A loan token that starts to charge a fee, pauses or blocks Credit** cannot be repaid while that lasts, and a default can still be claimed after the grace period and the notice (M-L). The same fee on the Pool's own asset stops repayments and liquidations there (M-P).
- **A cap on one transfer** below an offer's or a counter's escrow in Credit holds that escrow until the cap is lifted. A parked claim can be withdrawn in parts; escrow cannot (M-N).
- **A send tax on top in Credit.** The first payout that takes more than its amount removes the token from the allowlist. Later repayments, defaults and liquidations of loans already open still pay out in it, each with its tax (M-O).
- **A collateral token whose issuer freezes the Pool.** A liquidation still charges the liquidator and parks the collateral it cannot send. The owner stops that market's liquidations in the Pool (`setLiquidationsPaused`, audit 3 M-13) and impairs the market (M-S). `disableToken` in `PriceModule` still stops every price of the token, Credit liquidations of it included, as the report asks.
- **A send tax on top on Pool collateral** stops withdrawals of that collateral while it is on, and each liquidation pays its tax from the shared balance (M-T).

### Pool: fees on interest that is never paid, and the order of withdrawals (pre-audit M-V, M-W)

- The protocol's share of interest is booked when the interest accrues. If the loan then goes bad, that share is not taken back: liquidity providers carry it with the rest of the loss. It is at most the reserve share of the unpaid interest (M-V).
- A deposit goes to the markets by the room under their caps, and a withdrawal comes from them by what each has free. A deposit and a withdrawal in a row can therefore move liquidity out of a market whose cap is full and raise its rate until the next `reallocate`. It needs another market with far more room under its cap than the vault has free, so caps stay close to what is meant to be lent there (M-W).

## The owner (fix review of audit 3)

`OwnerTimelock` owns `PriceModule`, the Pool, Credit and the OTC. The Safe owns the timelock and reaches the four only through it. It holds no funds.

- `schedule(target, data)` announces a call and emits `Scheduled` with the time it can run from. `execute(target, data)` runs it from 24 hours later (`DELAY`), for 14 days (`GRACE`). `cancel(id)` withdraws it at once. `instant(target, data)` sends a call at once if it is on the instant list, and reverts `NotInstant` otherwise.
- The list is written in the constructor and the timelock has no setter. The delay and the list can only change by moving the four contracts to another owner, and that call waits 24 hours like every call that is not on the list.

| Contract | Waits 24 hours | Instant |
|---|---|---|
| PriceModule | `configureToken`, `configurePegged`, `setUsdToken`, `disableToken` | `setKeeperSigner`, `setKeeperMaxAge`, `setRouteB`, `setKeeperAlone`, `setFeedOff` |
| EquatorPool | `setMarket` when it lists a market or changes a loan-to-value limit or the bonus, `setCurve`, `setReserve`, `setMinDebt` | `setMarket` when only the cap of a listed market changes, `pause`, `unpause`, `disableMarket`, `setLiquidationsPaused`, `reallocate`, `setKeeper`, `impairMarket` |
| EquatorCredit | `setAllowedTokens(.., true)`, `setThresholdToken` to a higher level, `setFee`, `setInterestFee` | `setAllowedTokens(.., false)`, `setThresholdToken` to a lower level or 0, `pause`, `unpause`, `setMinPrincipal`, `setCaps` |
| EquatorOTC | `setAllowedTokens(.., true)`, `setFee` | `setAllowedTokens(.., false)`, `pause`, `unpause` |
| All four | `transferOwnership`, and any call not named here | `acceptOwnership` (used once, at deployment) |

**The price signer.** `setKeeperSigner` is instant, so a leaked keeper key is replaced at once. For 24 hours after it (`SIGNER_WAIT`, equal to the timelock's `DELAY`) the new signer cannot price a liquidation alone: while F is invalid, liquidations wait as they do for a token with "K alone" off. The signer set at deployment is not affected.

**What this does not cover.** The keeper key is an admin-level key: whoever holds the Safe and the keeper key set at deployment can switch RedStone off for a token at once and liquidate at the signer's price alone, and the keeper key alone can do so whenever RedStone has had no answer for `feedMaxAge`. It is kept apart from the Safe signers' keys. The 24 hours run on block time, through a chain stop too. Handing the timelock to an owner that cannot act ends every owner power, pause included. The watcher alerts on every `Scheduled`, `Executed`, `Cancelled` and `Instant` event of the timelock and on every `KeeperSignerSet`.

The owner's calls are written as Safe Transaction Builder files by `scripts/owner-batch.js`, and the stops are listed on the owner's page (`owner/equator-owner.html`).

## The OTC's sends (fix review ZC-M-07, ZC-M-29, ZC-M-31)

- Every send is measured: what the OTC books is what left its balance and what arrived, never the amount it asked for.
- A settlement is all or nothing. A `fill`, an `acceptCounter` or a fee in a token that takes less from the OTC than the amount sent reverts, so no trade settles on a short send.
- A refund the token refuses, or one the checks cannot confirm, is parked as a claim (`claimable`) for the user to withdraw later. `withdrawClaimable` reduces the claim by what left the OTC, and the rest stays claimable. `OfferCancelled` carries the whole refund, sent and parked.

## Route B and the USDC answer (ZC-M-35, acknowledged)

Route B prices at F, which divides a dated WHYPE answer by USDC's answer. RedStone push USDC on a 6 hour heartbeat, so that answer can be up to `feedMaxAge` old while the WHYPE answer is under 2 minutes old. The contracts do not date the USDC answer on the route: with a 6 hour heartbeat a dating rule would close route B almost always. The watcher compares RedStone's USDC answer with the market rate while the keeper is silent or a route is armed or open, alerts at 1% apart, and at 2% tells the Safe to turn route B off, which is instant.

## Settings the deployment keeps

- USDC is listed with `configurePegged` and its RedStone feed, and set as the USD token (`setUsdToken`) before any other token can have an F.
- WHYPE is listed with `configureToken` and its RedStone feed, with route B and "K alone" on. The switches survive every later `configureToken`. KNTQ and MONTRA are not listed in `PriceModule`.
- The Pool has one market, WHYPE, with a bonus of 6% set in `setMarket`.
- Every loan token in Credit has a smallest loan size.
- The keeper sends heartbeats every minute for WHYPE, and the watcher arms route B from its own wallet.
- `keeperMaxAge` is 15 seconds and the route B answer age is 2 minutes (ZC-M-30, ZC-M-36).
