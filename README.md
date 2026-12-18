# Equator

Equator's contracts on Elysium (chain id 99901) and the services that run beside them.

| Folder | What it is |
|---|---|
| `contracts/` | The five contracts, their tests and the deployment scripts. Start with [`contracts/README.md`](contracts/README.md). |
| `keeper/` | The keeper. It signs prices for `PriceModule`, sends a heartbeat for each token and closes loans that reach their liquidation level. |
| `watcher/` | The watcher. It runs apart from the keeper, opens the route that works without the keeper, and alerts on what the keeper cannot report about itself, including every owner call. |
| `owner/` | The static page the owner's wallet uses to accept ownership of a deployment and to pause. |
| `audits/` | The security review by Zero Cool. |

## Deployed contracts

Deployed on 18 December 2026 from commit `dfdddf21c9059e87de6cf9f8198c1f6c304a1872`, the commit Zero Cool reviewed. The sources are verified on the explorer.

| Contract | Address |
|---|---|
| `EquatorPool` | [`0xF7E8fb89C69b1665cEE6375090301014D44F3489`](https://elysium.kinetiq.xyz/address/0xF7E8fb89C69b1665cEE6375090301014D44F3489) |
| `EquatorCredit` | [`0xEbF5965005444060BB132f981A6dCd2144f214D1`](https://elysium.kinetiq.xyz/address/0xEbF5965005444060BB132f981A6dCd2144f214D1) |
| `EquatorOTC` | [`0x9b8430BCd64F5B307110F01bd85Dc9c68f6eC9bD`](https://elysium.kinetiq.xyz/address/0x9b8430BCd64F5B307110F01bd85Dc9c68f6eC9bD) |
| `PriceModule` | [`0x3a571bc10Bc533eb5fA68CbE04DBa9250dd2cA0d`](https://elysium.kinetiq.xyz/address/0x3a571bc10Bc533eb5fA68CbE04DBa9250dd2cA0d) |
| `OwnerTimelock` | [`0xcc06C2E1C4C4b7d7dE6a70B84B343E621aD27625`](https://elysium.kinetiq.xyz/address/0xcc06C2E1C4C4b7d7dE6a70B84B343E621aD27625) |

None of the contracts is upgradeable. The `OwnerTimelock` owns the other four, and a 3-of-4 Safe, [`0xCA194075e37Dd89dab0ac11a7adc569cd05855Ec`](https://elysium.kinetiq.xyz/address/0xCA194075e37Dd89dab0ac11a7adc569cd05855Ec), owns the timelock. A listing, a feed, a loan-to-value limit, the rate curve or a fee waits 24 hours between `schedule` and `execute` and is public for that time. Pausing and the other stops are instant, and so are the caps, the price switches and the keeper settings. The full table is under "The owner" in [`contracts/README.md`](contracts/README.md).

[`contracts/deployments/production.json`](contracts/deployments/production.json) records the deployment with its creation transactions.

## Audit

Zero Cool reviewed commit `dfdddf21c9059e87de6cf9f8198c1f6c304a1872` and completed the review on 18 December 2026. The report is [`audits/zero-cool-security-review-2026-12-18.pdf`](audits/zero-cool-security-review-2026-12-18.pdf). It lists 12 Medium and 2 Informational findings, all acknowledged.

The limits the design accepts are listed under "Accepted limits" in [`contracts/README.md`](contracts/README.md).

## Build and test

```
cd keeper && npm ci && cd ..
cd contracts && npm ci
npx hardhat test
```

One contract test signs prices with the keeper's own code, which is why the keeper's packages are installed first.
