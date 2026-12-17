# Equator app

OTC escrow and swaps for any Elysium token. Vite + React + wagmi/viem.

- `npm ci && npm run dev` for local work, `npm run build` for the static build in `dist/`.
- Env vars are in `.env.example`. All are public build-time values (they end up in the browser bundle), so restrict the Alchemy and 0x keys to the app's domain in their dashboards.
- Tokens: any ERC-20 on Elysium with a pool on Uniswap v2/v3/v4 or Montra, checked through GeckoTerminal. Logos and USD prices come from GeckoTerminal; tokens without a logo get a monogram.
- Swap: 0x Swap API (allowance-holder) through `../swap-proxy`, which keeps the 0x key server-side and pins the 0.1% fee to `FEE_RECIPIENT`. 0x does not allow browser calls with a key.
- `#deploy` deploys `EquatorOTC` from the connected wallet. After deploying, set `VITE_OTC_ADDRESS` and rebuild.
