import { defineChain, type Address } from "viem";

const key = import.meta.env.VITE_ALCHEMY_KEY as string | undefined;
export const RPC_URL =
  (import.meta.env.VITE_ELYSIUM_RPC_URL as string | undefined) ||
  (key ? `https://elysium-mainnet.g.alchemy.com/v2/${key}` : "");

export const elysium = defineChain({
  id: 99901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

/** Contract address: build-time env first, then the one saved by the deploy page in this browser. */
export function otcAddress(): Address | undefined {
  const env = import.meta.env.VITE_OTC_ADDRESS as string | undefined;
  if (env && /^0x[0-9a-fA-F]{40}$/.test(env)) return env as Address;
  try {
    const s = localStorage.getItem("equator.otc");
    if (s && /^0x[0-9a-fA-F]{40}$/.test(s)) return s as Address;
  } catch {}
  return undefined;
}

export const WHYPE: Address = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";
export const USDC: Address = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";

/** A pasted token is tradable when GeckoTerminal lists a pool for it on one of these venues. */
export const ALLOWED_DEX = /^(uniswap-v[234]-elysium|montra)/;

export const GT = "https://api.geckoterminal.com/api/v2/networks/elysium";
