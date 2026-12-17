# Equator keeper

Signs Hyperliquid mark prices (K) for `PriceModule`, publishes them at `GET /prices` so anyone can liquidate, sends a
heartbeat for each token every minute, and closes threshold loans that reach their threshold. With `POOL_ADDRESS` it
also backstops pool positions past their `backstopLtv` and serves `GET /loans`.

The contracts it runs on (audit 3, fix plan v7) price from K and F, the token's RedStone answer in USDC
(`PriceModule.feedPrice`): opens at min(K, F), liquidations triggered at max(K, F). No contract and no part of the
keeper reads a pool.

Signing runs in its own loop and needs no RPC: a slow RPC, a stuck transaction or a hanging webhook cannot stop
it. Each token is signed on its own, so one missing or broken price pauses only that token. Every fetch, RPC call,
transaction wait and alert has a timeout. A transaction that is not mined in `TX_WAIT_MS` is looked up and, if
still pending, replaced at the same nonce.

`GET /health` returns 503, with the reasons in `problems`, when any signed token has no fresh signature (15 s), the
loans were not checked in the last minute, the signing wallet or the heartbeat wallet holds less than `MIN_GAS` HYPE,
the backstop holds less than `BACKSTOP_MIN_USDC` USDC (or may not spend it yet), the stuck-K rule has stopped a token,
the history scan has not caught up after `SCAN_GRACE_MS`, or the host clock is more than 10 s off the chain's. It also
names the chain, Credit, Pool and PriceModule the keeper runs on.

The history scan never holds up the checks: each work loop reads at most `SCAN_BUDGET_MS` of loan and pool history,
then checks every loan and position already known. A fresh container (no `STATE_FILE`) catches up over a few loops.

A signature is good on chain for 15 s for a borrow, a collateral withdrawal or a loan open
(`PriceModule.OPEN_KEEPER_AGE`), 30 s for a liquidation and 60 s for a heartbeat. The keeper stops serving one at
12 s, so whatever `GET /prices` returns still opens a loan; a client should fetch it right before it sends. A price
that is being held (past its band, see below) is not served during the hold: the last signature is from before the
move.

Start-up reads that decide how the keeper prices (`PriceModule.config`, `pegged` and `routeB`) are retried and then
stop the keeper rather than guess. It refuses a PriceModule from before the audit 3 fixes, and a `dex` token in
`TOKENS` (the contracts no longer price from pools).

Every 10 s it reads F for each signed token and compares it with K. `/health` shows them under `priceGaps`
(information, not a problem). Past the token's band it alerts every 10 minutes while it lasts: with K above F
liquidations are triggered at K, so check K; with K under F liquidations wait for F, so check whether F is stuck. A
token with no valid F is alerted too: its opens are refused and WHYPE liquidates at K alone (KNTQ and MONTRA are not
priced by the contracts any more, so the keeper does not sign them). While the contract refuses the prices the keeper does not try to liquidate; it
acts on the first loop after it accepts them again.

### Price safety

- **Hold (audit C-03, fix review ZC-M-39 to ZC-M-41).** A new price is held, not signed, when it moved more than the
  token's band (`maxDeviationBps` in the PriceModule: 1.5% for WHYPE) since the last signed price, when it newly sits
  more than that band under F, or when it is the first price after a start and no valid F is within the band of it.
  The keeper keeps every read of the last minute. Take the newest read that is at least `HOLD_CONFIRM_MS` (15 s) old
  and the reads since, at least three. A held price is signed only when that oldest read and more than half of the
  reads before this one are within the band of it (it has stood at that level for 15 s, one stray read aside; with
  only three reads all must agree), or when none of them moved more than the band from the read before (a steady
  move). So a one-read wick is never signed, also when it lands on the read that would have confirmed a move; after a
  wick the next read at the old level is signed at once; the old price on one read in four is not signed again and
  does not keep the market's price unsigned. A mark that keeps jumping more than the band between reads is not signed
  until it settles for 15 s. A price past the band is also never signed before the last signature is
  `keeperMaxAge + 2 s` old (plus the measured clock skew): by then the contracts no longer accept that signature for a
  liquidation (ZC-M-30). The last signature is not served during a hold. Holds are alerted and listed under
  `holding`, and a hold open for a minute is alerted again.
- **Stuck K (audit 3 change 3, fix review ZC-M-44; perp marks and tokens with route B on: WHYPE).** When K has not
  changed at all for `STUCK_K_MS` (150 s) the keeper stops signing the token, heartbeats included, and alerts,
  whatever F shows: a perp mark moves all the time, so an unchanged one is a frozen mark or a repeated old price.
  Three minutes after its last signature for the token it calls `armFallback(token)`, and again every minute, so
  route B takes over at F where it is on and F is valid (the watcher's calls cover it too); otherwise liquidations of
  the token wait. It resumes, with an alert, as soon as K moves, and the first price after it is judged as a new
  start.
- **Heartbeats.** Route B can be armed after 3 minutes with no word from the keeper for a token, and opens 2 minutes
  later. Every `HEARTBEAT_MS` (1 min) the keeper sends `PriceModule.heartbeat(token, price)` for each signed token;
  a failed one is retried after `HEARTBEAT_RETRY_MS` (12 s). Due heartbeats go in one Multicall3 `aggregate3`
  transaction with failures allowed, and the result of each is read from the receipt's `KeeperHeartbeat` events:
  three failures in a row for a token are alerted. The heartbeats run in their own loop (Zero Cool H-02), a token
  whose route was armed on chain gets one at once, and one also goes out when the price moved `HEARTBEAT_MOVE_BPS`
  (2%) since the last. With `HEARTBEAT_PK` they are sent from a second key with its own gas; fund that wallet with
  most of the HYPE (about 0.08 HYPE a day for two tokens) and keep `MIN_GAS` (0.5 HYPE, a week) on both. Credit and
  the Pool also pass every keeper price they use on as a heartbeat.
- **Backstop.** The keeper backstops a pool position with its own USDC only past the market's `backstopLtv` (85%),
  and not in a market whose liquidations the owner stopped. There is no flag and no bonus clock any more.

Pegged tokens (USDC) are never sent with a keeper price and are left out of `GET /prices`: the contracts price
them at $1 without checking the signature, but still record its timestamp, so a junk USDC price dated in the future
would otherwise block every later call that carries a real one (`OldKeeperPrice`). Callers send the empty price
(`timestamp = 0`) for them.

The keeper's signature covers the PriceModule address, so the keeper and the app move to a redeployed set in one step.

Run **one instance per key**: two instances with the same key collide on nonces. For a second keeper, use a
second key (and register it with the contracts) instead.

| Env | Value |
| --- | --- |
| `RPC_URL` | Elysium RPC |
| `CREDIT_ADDRESS` | EquatorCredit address |
| `POOL_ADDRESS`, `POOL_FROM_BLOCK` | Optional EquatorPool and its first block |
| `KEEPER_PK` | Key matching `PriceModule.keeperSigner()`; also pays gas for liquidations |
| `TOKENS` | `[{"address":"0x..","hl":"HYPE","market":"perp"}, {"address":"0x..","hl":"USDC","market":"usd"}]` |
| `ALERT_WEBHOOK` | Optional Slack/Discord webhook for liquidations, low gas, stuck transactions, repeated failures, K and F far apart, and the stuck-K rule |
| `POLL_MS` / `PRICE_MS` / `SCAN_MS` | Work loop, signing and scan periods: 4000 / 5000 / 30000 |
| `RPC_TIMEOUT_MS` / `FETCH_TIMEOUT_MS` / `TX_WAIT_MS` | Timeouts: 10000 / 4000 / 45000 |
| `MIN_GAS` | HYPE under which it alerts and reports unhealthy, on both wallets, default 0.5 |
| `BACKSTOP_MAX` | Most USDC one backstop may spend, default all the keeper holds |
| `BACKSTOP_MIN_USDC` | `/health` reports the backstop unfunded under this, default `BACKSTOP_MAX` or 1 |
| `STATE_FILE` | Scan cursors kept across restarts, default `.keeper-state.json` (put it on a persistent disk) |
| `SCAN_BUDGET_MS` / `SCAN_GRACE_MS` | History read per loop / how long catching up may take before `/health` says so: 2000 / 900000 |
| `HOLD_CONFIRM_MS` | How long a price past its band must hold before it is signed: 15000 |
| `STUCK_K_MS` | How long an unchanged K, with F past the band below it, stops a route-B token: 150000 |
| `HEARTBEAT_MS` / `HEARTBEAT_RETRY_MS` | Heartbeat period per token (0 to turn off) / retry after a failure: 60000 / 12000 |
| `HEARTBEAT_MOVE_BPS` | A heartbeat also goes out when the price moved this far since the last one: 200 |
| `MULTICALL` | Multicall3 for batched reads and heartbeats, default `0xcA11bde05977b3631167028862bE2a173976CA11` |
| `HEARTBEAT_PK` | Optional second key (with a little HYPE for gas) that sends the heartbeats; default: the keeper's key |

Render: Web Service, root `keeper`, build `npm ci`, start `node testnet-run.mjs`, health check path `/alive` (see
below).

## Production deploy (the hosted service)

`testnet-run.mjs` is the entry point on Render. It asks the RPC for its chain id at start. On Elysium mainnet
(99901) it runs nothing but `SUITE=production` (a rehearsal there needs `MAINNET_REHEARSAL=1`), the keeper-only mode
runs only when `PROD_CREDIT` and `PROD_POOL` are the Credit and Pool recorded in `contracts/deployments/production.json`,
and any setting that would leave the live contracts without a keeper (a missing key, a wrong `NETWORK`, a deployer
nonce that does not match, a failed dry run) stops the service with exit 1 and an alert. A manual deploy with a wrong
setting then fails on Render and the instance before it keeps running. Commit `production.json` with the new
addresses before pointing the service at a redeployed set.

Its own endpoints:

- `/health`: the keeper's `/health`, and on mainnet also 503 unless the keeper answers for the expected chain,
  Credit, Pool and PriceModule. The rehearsal's start-up stages never count as healthy on mainnet. For alerts.
- `/alive`: the host's health check. 503 only where a restart or a failed deploy is the right answer: no keeper
  answering, the wrong contracts, a crash loop, or a work loop that has not checked anything for 5 minutes. A
  problem a restart cannot fix (an unfunded backstop, low gas) shows on `/health` and in alerts, not here.
- With `ALERT_WEBHOOK` set, the wrapper alerts when `/health` has not been ok for `HEALTH_ALERT_MS` (3 minutes),
  every 30 minutes while it lasts, and once when it recovers. `/health` lists a warning while `ALERT_WEBHOOK` is not
  set on mainnet, and while `DEPLOYER_PK` or `BORROWER_PK` is still set on a keeper-only service. The keeper never
  receives those two keys.

With `SUITE=production` and `NETWORK=elysium`:

- `PROD_CREDIT`, `PROD_POOL` and `PROD_FROM_BLOCK` set to a deployment: it runs the keeper only, and needs only
  `KEEPER_PK`.
- `PROD_CREDIT=new`: it deploys a fresh set with `contracts/scripts/deploy-production.js`, then runs the keeper on
  it. It needs `DEPLOYER_PK`, `KEEPER_PK`, `OWNER` and `FEE_RECIPIENT`, and it deploys only while the deployer's
  nonce equals `PROD_DEPLOY_NONCE`, so a restart can never deploy twice. The log ends with the three values to
  set (`PROD_CREDIT`, `PROD_POOL`, `PROD_FROM_BLOCK`); the owner then accepts ownership on the owner's page
  (`owner/equator-owner.html`, rebuilt after `production.json` is committed). Remove `DEPLOYER_PK` from the service afterwards.
- `PROD_DRYRUN=1` with it: the deploy and a smoke test run first on a local fork of Elysium, and the result is
  under `prodDryrun` at `/status`. A rehearsal that fails stops there and nothing is deployed.

A keeper signs for one PriceModule. After a redeploy the old set has no keeper: its positions cannot be
liquidated and nothing can be borrowed on it, while repaying, withdrawing collateral with no debt and LP
withdrawals keep working. Close what is open on the old set first.

Without access to Elysium, `LOCAL_ELYSIUM=1 npx hardhat run scripts/prod-local.js` (in `contracts`) runs the same
deploy and smoke test on a plain local chain against stand-ins at the Elysium addresses.

### The owner's page

The owner's signing page is no longer served by this service (audit L-06). It is the static
[`owner/equator-owner.html`](../owner/README.md), built from `contracts/deployments/production.json` and opened from
the owner's own computer. `/own` answers 410. `/own.json` is still served, read-only: the contracts the service runs
on (Credit and Pool from the settings, and the PriceModule they name on the chain) and the ones earlier deployments
left behind (`replaces`, `replacedPools` and `earlier` in `production.json`, plus `PROD_OLD`).

`/status`, `/health`, `/own` and `/own.json` answer by path: a query string is ignored.

## Testnet run

```
cd contracts
node scripts/new-keys.js                 # writes .env.testnet, prints 3 addresses to fund
set -a; . ./.env.testnet; set +a
npx hardhat run scripts/deploy-testnet.js --network elysiumTestnet
# start the keeper with the printed TOKENS and CREDIT_ADDRESS
npx hardhat run scripts/testnet-scenario.js --network elysiumTestnet
```
