# Equator watcher

A separate service, on another host than the keeper (audit 3, fix plan v7 change 6). It keeps route B working while
the keeper is down, and alerts on what the keeper can't report about itself.

- **Arms route B.** For each token whose `PriceModule.routeB` switch is on (WHYPE), it calls `armFallback(token)` from
  its own wallet as soon as the last keeper heartbeat is 3 minutes old (`KEEPER_SILENCE`), and again every minute
  while the keeper stays silent. An arm lapses 3 minutes after its last call, so these calls keep it alive. The route
  opens 2 minutes after the arm (`ARM_DELAY`), at RedStone's first push after it.
- **Alerts** (to `ALERT_WEBHOOK`): a route armed, and closed again; each Pool and Credit liquidation, marked as route B
  when the route was still armed right after it (every keeper price the contracts use clears the arm); K and F past
  the token's band; a stuck F (unchanged for `STUCK_F_MS` while K fell past the band under it, the case for the Safe's
  "feed off" switch); a token with no valid F; a feed answer older than `FEED_AGE_WARN` of its `feedMaxAge`, the USDC
  one included; "K alone" left on, with route B off and F valid; low balances on its own wallet, the keeper's signing
  and heartbeat wallets (HYPE) and the keeper's backstop (USDC); open debt close to a cap (each Pool market's debt
  against its cap, and Credit's open threshold loans against their total cap) at 80% and 95%, and once when it falls
  back under 80%.
- **Owner calls** (fix review of audit 3). The four contracts are owned by the `OwnerTimelock`, and a listing, a feed, a loan-to-value limit, a rate or a fee waits 24 hours between `schedule` and `execute`. The watcher alerts on every `Scheduled` event with the call in words and the time it can run from, again when the call becomes ready, and when it is executed or cancelled. Instant calls (pause, delisting, the three price switches) are alerted too, and so is every `KeeperSignerSet`: after it the new price signer cannot price a liquidation alone for 24 hours. The 24 hours are only worth something if somebody is told, so these alerts have to be live before the contracts take deposits. `/health` reports a problem while `PriceModule`'s owner is a timelock and `TIMELOCK_ADDRESS` is not set to it.
- **Route B on an old answer.** While route B is open and RedStone's answer for the token is older than `ROUTE_B_WARN_AGE` (60 s).
- **USDC against the market** (ZC-M-35). Route B divides a dated WHYPE answer by an undated USDC answer. While the keeper has been silent for `KEEPER_SILENCE`, or a route is armed or open, the watcher compares RedStone's USDC answer with the market rate from two independent sources (Kraken and Bitstamp by default). It alerts at 1% apart, and at 2% tells the Safe to turn route B off (`setRouteB(token, false)`, instant through the timelock). The worst source counts.
- **Unknown is not fine** (ZC-I-07, ZC-I-14). Every reading has three states. A value that could not be read (F, the keeper's price for a token, a feed's age, the market rate, the owner) is reported as unknown on `/health` and in the alert, and never ends an alert as if the problem had gone. Old feed answers, USDC's included, go to the alert webhook and not only to `/health`.
- **`GET /health`**: 503 with the reasons while any of those holds, or while a round has not completed recently. `alerts` on it counts the alerts still waiting to be sent and the ones given up (`lost`); a lost alert is in the service log with its text.

K comes from the keeper's `GET /prices` (`KEEPER_URL`). Without it the gap and stuck-F alerts are off.

| Env | Value |
| --- | --- |
| `RPC_URL` | Elysium RPC |
| `PRICE_MODULE` | PriceModule address |
| `POOL_ADDRESS`, `CREDIT_ADDRESS` | Optional, for liquidation and cap alerts (Credit's cap alert needs `USDC_ADDRESS` too) |
| `TOKENS` | `[{"address":"0x..","name":"WHYPE"}]` (not USDC; KNTQ has no price since the fix review of audit 3) |
| `WATCHER_PK` | The watcher's own key; fund it with about 0.2 HYPE (an arm call every minute only while the keeper is down) |
| `KEEPER_URL` | The keeper's base URL |
| `TIMELOCK_ADDRESS` | The `OwnerTimelock` that owns the four contracts, for the owner alerts |
| `OTC_ADDRESS` | Optional, to name the OTC in the owner alerts |
| `ROUTE_B_WARN_AGE`, `USDC_WARN_BPS`, `USDC_OFF_BPS`, `USDC_RATE_SOURCES` | Optional: 60, 100, 200, and a JSON list of `{name,url,path}` |
| `KEEPER_ADDRESS` / `HEARTBEAT_ADDRESS` | The keeper's signing and heartbeat wallets |
| `USDC_ADDRESS` | The Pool's asset, for the backstop balance |
| `MIN_GAS` / `MIN_GAS_WATCHER` | HYPE floors for the keeper's wallets / its own: 0.5 / 0.05 |
| `BACKSTOP_MIN_USDC` | Backstop USDC floor: 1 |
| `ALERT_WEBHOOK` | Slack/Discord-compatible webhook. Alerts are sent one at a time, in order; one that does not arrive (no connection, a timeout, a rate limit, a server error) is sent again, up to five tries with growing waits |
| `POLL_MS` / `STUCK_F_MS` / `FEED_AGE_WARN` | 15000 / 300000 / 0.8 |
| `CAP_WARN_BPS` | Cap levels to alert at, in bps: `8000,9500` |
| `PORT` / `FROM_BLOCK` | 8081 / the head at start |

Run: `npm ci && npm start`. Tests: `npm test`.
