import type { Address, Hex } from "viem";

/** Swaps route through the 0x Swap API (live on Elysium). Equator adds a 0.1% fee in the token bought. */
export const SWAP_FEE_BPS = 10;
export const FEE_RECIPIENT = ((import.meta.env.VITE_FEE_RECIPIENT as string) ||
  "0x14cac467e259218aDFcf30b69a98d1CB3d89B035") as Address;
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;

/** Quotes go through Equator's proxy, which holds the 0x key and pins the fee. */
const API = (import.meta.env.VITE_SWAP_PROXY as string | undefined)?.replace(/\/$/, "");
export const swapEnabled = !!API;

export type Quote = {
  buyAmount: bigint;
  minBuyAmount: bigint;
  fee: bigint;
  sources: string[];
  spender?: Address; // set when an approval is needed
  tx?: { to: Address; data: Hex; value: bigint; gas?: bigint };
};

export async function getQuote(p: {
  sellToken: Address;
  buyToken: Address;
  sellAmount: bigint;
  taker?: Address;
  slippageBps: number;
  firm: boolean;
}): Promise<Quote> {
  const q = new URLSearchParams({
    chainId: "99901",
    sellToken: p.sellToken,
    buyToken: p.buyToken,
    sellAmount: p.sellAmount.toString(),
    slippageBps: String(p.slippageBps),
  });
  if (p.taker) q.set("taker", p.taker);
  const r = await fetch(`${API}/${p.firm ? "quote" : "price"}?${q}`);
  const j = await r.json();
  if (!r.ok) throw new Error(j?.message || j?.name || `Quote failed (${r.status})`);
  if (j.liquidityAvailable === false) throw new Error("No route for this pair right now.");
  const fills: any[] = j.route?.fills || [];
  return {
    buyAmount: BigInt(j.buyAmount),
    minBuyAmount: BigInt(j.minBuyAmount ?? j.buyAmount),
    fee: BigInt(j.fees?.integratorFee?.amount ?? 0),
    sources: [...new Set(fills.map((f) => String(f.source)))],
    spender: j.issues?.allowance ? (j.issues.allowance.spender as Address) : undefined,
    tx: j.transaction
      ? {
          to: j.transaction.to,
          data: j.transaction.data,
          value: BigInt(j.transaction.value || 0),
          gas: j.transaction.gas ? BigInt(j.transaction.gas) : undefined,
        }
      : undefined,
  };
}
