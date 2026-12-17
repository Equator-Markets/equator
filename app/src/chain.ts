import { useCallback, useEffect, useMemo, useState } from "react";
import { getAddress, maxUint256, type Address, type PublicClient, type WalletClient } from "viem";
import { erc20Abi, otcAbi, whypeAbi } from "./abi";
import { WHYPE, otcAddress } from "./config";
import { DEFAULT_TOKENS, prices, savedTokens, type Token } from "./tokens";

export type Offer = {
  id: bigint;
  maker: Address;
  taker: Address;
  sellToken: Address;
  buyToken: Address;
  sellAmount: bigint;
  buyAmount: bigint;
  sellRemaining: bigint;
  expiry: bigint;
  allowPartial: boolean;
  open: boolean;
};
export type Counter = {
  id: bigint;
  offerId: bigint;
  proposer: Address;
  sellAmount: bigint;
  buyAmount: bigint;
  expiry: bigint;
  open: boolean;
};

const ZERO = "0x0000000000000000000000000000000000000000";
export const isPublic = (o: Offer) => o.taker === ZERO;
export const eq = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Reads every offer and counter from the escrow. Small enough to read directly until volume grows. */
export function useBook(client: PublicClient | undefined, tick: number) {
  const [offers, setOffers] = useState<Offer[]>([]);
  const [counters, setCounters] = useState<Counter[]>([]);
  const [error, setError] = useState<string>();
  const addr = otcAddress();
  useEffect(() => {
    if (!client || !addr) return;
    let live = true;
    (async () => {
      try {
        const [n, m] = (await Promise.all([
          client.readContract({ address: addr, abi: otcAbi, functionName: "offerCount" }),
          client.readContract({ address: addr, abi: otcAbi, functionName: "counterCount" }),
        ])) as [bigint, bigint];
        const ids = Array.from({ length: Number(n) }, (_, i) => BigInt(i + 1));
        const cids = Array.from({ length: Number(m) }, (_, i) => BigInt(i + 1));
        const os = await Promise.all(ids.map((id) => client.readContract({ address: addr, abi: otcAbi, functionName: "getOffer", args: [id] })));
        const cs = await Promise.all(cids.map((id) => client.readContract({ address: addr, abi: otcAbi, functionName: "getCounter", args: [id] })));
        if (!live) return;
        setOffers(os.map((o: any, i) => ({ ...o, id: ids[i] })));
        setCounters(cs.map((c: any, i) => ({ ...c, id: cids[i] })));
        setError(undefined);
      } catch (e: any) {
        if (live) setError(e?.shortMessage || e?.message || "Could not read offers");
      }
    })();
    return () => {
      live = false;
    };
  }, [client, addr, tick]);
  return { offers, counters, error, addr };
}

/** Token metadata for everything on screen: defaults, saved, and any token an offer references. */
export function useTokens(client: PublicClient | undefined, offers: Offer[], tick: number) {
  const [map, setMap] = useState<Record<string, Token>>(() => {
    const m: Record<string, Token> = {};
    for (const t of [...DEFAULT_TOKENS, ...savedTokens()]) m[t.address.toLowerCase()] = t;
    return m;
  });
  const need = useMemo(
    () => [...new Set(offers.flatMap((o) => [o.sellToken.toLowerCase(), o.buyToken.toLowerCase()]))].filter((a) => !map[a]),
    [offers, map]
  );
  useEffect(() => {
    if (!client || !need.length) return;
    (async () => {
      const add: Record<string, Token> = {};
      for (const a of need) {
        const address = getAddress(a);
        try {
          const [symbol, name, decimals] = await Promise.all([
            client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
            client.readContract({ address, abi: erc20Abi, functionName: "name" }),
            client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
          ]);
          add[a] = { address, symbol, name, decimals: Number(decimals) };
        } catch {
          add[a] = { address, symbol: a.slice(0, 6), name: "Unknown token", decimals: 18 };
        }
      }
      setMap((m) => ({ ...m, ...add }));
    })();
  }, [client, need.join(",")]);
  // logos + USD prices from GeckoTerminal, refreshed with the book
  const keys = Object.keys(map).sort().join(",");
  useEffect(() => {
    const addrs = Object.keys(map) as Address[];
    prices(addrs)
      .then((p) =>
        setMap((m) => {
          const n = { ...m };
          for (const [a, v] of Object.entries(p)) if (n[a]) n[a] = { ...n[a], priceUsd: v.usd ?? n[a].priceUsd, logo: n[a].logo || v.logo };
          return n;
        })
      )
      .catch(() => {});
  }, [keys, Math.floor(tick / 4)]);
  const add = useCallback((t: Token) => setMap((m) => ({ ...m, [t.address.toLowerCase()]: t })), []);
  return { tokens: map, add };
}

export function useBalances(client: PublicClient | undefined, who: Address | undefined, list: Token[], tick: number) {
  const [bal, setBal] = useState<Record<string, bigint>>({});
  const [native, setNative] = useState<bigint>(0n);
  const keys = list.map((t) => t.address).join(",");
  useEffect(() => {
    if (!client || !who) return;
    Promise.all([
      client.getBalance({ address: who }),
      ...list.map((t) => client.readContract({ address: t.address, abi: erc20Abi, functionName: "balanceOf", args: [who] }).catch(() => 0n)),
    ]).then(([n, ...b]) => {
      setNative(n as bigint);
      const m: Record<string, bigint> = {};
      list.forEach((t, i) => (m[t.address.toLowerCase()] = b[i] as bigint));
      setBal(m);
    });
  }, [client, who, keys, tick]);
  return { bal, native };
}

/** Run a transaction and wait for it, reporting each step. */
export async function send(pc: PublicClient, wc: WalletClient, req: any, step: (s: string) => void, label: string) {
  step(label + "…");
  const hash = await wc.writeContract({ ...req, account: wc.account!, chain: wc.chain });
  step(label + ": confirming");
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(label + " failed on-chain");
  return hash;
}

/** Wrap native HYPE when the user holds less WHYPE than needed. */
export async function ensureWrapped(pc: PublicClient, wc: WalletClient, token: Address, amount: bigint, step: (s: string) => void) {
  if (!eq(token, WHYPE)) return;
  const have = await pc.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [wc.account!.address] });
  if (have >= amount) return;
  await send(pc, wc, { address: token, abi: whypeAbi, functionName: "deposit", value: amount - have }, step, "Wrap HYPE");
}

export async function ensureAllowance(
  pc: PublicClient,
  wc: WalletClient,
  token: Address,
  spender: Address,
  amount: bigint,
  step: (s: string) => void,
  symbol: string
) {
  const a = await pc.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [wc.account!.address, spender] });
  if (a >= amount) return;
  await send(pc, wc, { address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] }, step, `Approve ${symbol}`);
}

export { maxUint256 };
