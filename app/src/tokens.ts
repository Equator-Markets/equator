import { getAddress, isAddress, type Address, type PublicClient } from "viem";
import { ALLOWED_DEX, GT, USDC, WHYPE } from "./config";
import { erc20Abi } from "./abi";

export type Token = {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
  logo?: string;
  priceUsd?: number;
  venues?: string[];
};

/** HYPE is traded as WHYPE inside the escrow; the app wraps native HYPE for the user. */
export const DEFAULT_TOKENS: Token[] = [
  { address: getAddress(WHYPE), symbol: "HYPE", name: "HYPE (wrapped as WHYPE)", decimals: 18, logo: "/tokens/hype.png" },
  { address: getAddress(USDC), symbol: "USDC", name: "USD Coin", decimals: 6, logo: "/tokens/usdc.png" },
  { address: getAddress("0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0"), symbol: "KNTQ", name: "Kinetiq Governance Token", decimals: 18, logo: "https://coin-images.coingecko.com/coins/images/70252/large/kntq.png" },
  { address: getAddress("0x063f7cc5339f92a5fd7baf3d22233044fda1f327"), symbol: "MONTRA", name: "Montra", decimals: 18, logo: "https://cdn.dexscreener.com/cms/images/KbvK5EXrot6-1bqi" },
];

/** Tokens Equator lists. Every other token is shown as unverified, with its contract address (audit ZC-M-01). */
const LISTED = new Set(DEFAULT_TOKENS.map((t) => t.address.toLowerCase()));
export const isListed = (address?: string) => !!address && LISTED.has(address.toLowerCase());

const skeleton = (s: string) => s.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
const LISTED_NAMES = DEFAULT_TOKENS.flatMap((t) => {
  const sym = skeleton(t.symbol);
  return [sym, "W" + sym, sym.replace(/^W/, ""), skeleton(t.name)].filter(Boolean).map((k) => [k, t.symbol] as const);
});
/**
 * The listed token an unlisted token imitates: the same symbol or name (ignoring case, dots, spaces and a W prefix,
 * or with something added after a symbol of 4+ characters),
 * or "a listed token" when its symbol or name uses characters outside plain ASCII (like a Cyrillic "С" in "USDС").
 */
export function imitates(t?: Pick<Token, "address" | "symbol" | "name">): string | undefined {
  if (!t || isListed(t.address)) return undefined;
  for (const k of [skeleton(t.symbol || ""), skeleton(t.name || "")]) {
    // the same name, or a listed symbol of 4+ characters with something added ("USDC.e", "USDC2")
    const hit = LISTED_NAMES.find(([n]) => n === k || (n.length >= 4 && k.startsWith(n)));
    if (k && hit) return hit[1];
  }
  if (/[^\x20-\x7e]/.test((t.symbol || "") + (t.name || ""))) return "a listed token";
  return undefined;
}

const KEY = "equator.tokens";
export function savedTokens(): Token[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "[]");
  } catch {
    return [];
  }
}
export function saveToken(t: Token) {
  const list = savedTokens().filter((x) => x.address.toLowerCase() !== t.address.toLowerCase());
  try {
    localStorage.setItem(KEY, JSON.stringify([t, ...list].slice(0, 50)));
  } catch {}
}

const GT_ROOT = "https://api.geckoterminal.com/api/v2/";
const PROXY = (import.meta.env.VITE_SWAP_PROXY as string | undefined)?.replace(/\/$/, "");
/** GeckoTerminal through Equator's caching proxy (shared by all visitors), then directly as a fallback. */
export async function gt(path: string) {
  const full = path.startsWith("http") ? path : GT + path;
  if (PROXY && full.startsWith(GT_ROOT)) {
    try {
      const ctl = new AbortController();
      const id = setTimeout(() => ctl.abort(), 9000);
      const r = await fetch(`${PROXY}/gt/${full.slice(GT_ROOT.length)}`, { signal: ctl.signal });
      clearTimeout(id);
      if (r.ok) return r.json();
    } catch {}
  }
  const r = await fetch(full, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
  return r.json();
}

const clean = (u?: string | null) => (u && !u.includes("missing") ? u : undefined);

/** DexScreener fills the many Elysium logos GeckoTerminal lacks. Results are cached in the browser. */
const LOGO_KEY = "equator.logos";
const logoCache: Record<string, string> = (() => {
  try {
    return JSON.parse(localStorage.getItem(LOGO_KEY) || "{}");
  } catch {
    return {};
  }
})();
const tried = new Set<string>();
export async function dexLogos(addrs: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const ask: string[] = [];
  for (const raw of addrs) {
    const a = raw.toLowerCase();
    if (logoCache[a]) out[a] = logoCache[a];
    else if (!tried.has(a)) ask.push(a);
  }
  for (let i = 0; i < ask.length; i += 30) {
    const chunk = ask.slice(i, i + 30);
    chunk.forEach((a) => tried.add(a));
    try {
      const r = await fetch(`https://api.dexscreener.com/tokens/v1/elysium/${chunk.join(",")}`);
      if (!r.ok) {
        chunk.forEach((a) => tried.delete(a));
        continue;
      }
      for (const p of (await r.json()) || []) {
        const a = p?.baseToken?.address?.toLowerCase();
        const img = p?.info?.imageUrl;
        if (a && img && chunk.includes(a) && !out[a]) out[a] = logoCache[a] = img;
      }
    } catch {
      chunk.forEach((a) => tried.delete(a));
    }
  }
  try {
    localStorage.setItem(LOGO_KEY, JSON.stringify(logoCache));
  } catch {}
  return out;
}

/** Give every token without a logo a DexScreener one, when it has one. */
export async function withLogos<T extends { address: string; logo?: string }>(list: T[]): Promise<T[]> {
  const need = list.filter((t) => !t.logo).map((t) => t.address);
  if (!need.length) return list;
  const m = await dexLogos(need).catch(() => ({} as Record<string, string>));
  return list.map((t) => (t.logo || !m[t.address.toLowerCase()] ? t : { ...t, logo: m[t.address.toLowerCase()] }));
}

export type LookupResult = { token: Token; tradable: boolean; reason?: string };

/** Resolve a pasted contract: on-chain ERC-20 data is the truth; GeckoTerminal adds logo, price and pools. */
export async function lookupToken(client: PublicClient, raw: string): Promise<LookupResult> {
  if (!isAddress(raw.trim())) throw new Error("That is not a contract address.");
  const address = getAddress(raw.trim());
  const [symbol, name, decimals] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address, abi: erc20Abi, functionName: "name" }),
    client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]).catch(() => {
    throw new Error("No ERC-20 token at that address on Elysium.");
  });
  const token: Token = { address, symbol, name, decimals: Number(decimals) };
  try {
    const j = await gt(`/tokens/${address.toLowerCase()}?include=top_pools`);
    const a = j.data?.attributes || {};
    token.logo = clean(a.image_url);
    token.priceUsd = a.price_usd ? Number(a.price_usd) : undefined;
    const dexes: string[] = (j.included || [])
      .filter((p: any) => p.type === "pool")
      .map((p: any) => p.relationships?.dex?.data?.id as string)
      .filter(Boolean);
    token.venues = [...new Set(dexes)];
  } catch {
    token.venues = [];
  }
  if (!token.logo) token.logo = (await dexLogos([address]).catch(() => ({} as Record<string, string>)))[address.toLowerCase()];
  const ok = (token.venues || []).some((d) => ALLOWED_DEX.test(d));
  return ok
    ? { token, tradable: true }
    : { token, tradable: false, reason: "No Uniswap or Montra pool found for this token on Elysium yet." };
}

/** Search by name or ticker across Elysium pools. */
export async function searchTokens(q: string): Promise<Token[]> {
  const j = await gt(`https://api.geckoterminal.com/api/v2/search/pools?query=${encodeURIComponent(q)}&network=elysium&include=base_token,quote_token`);
  const pools = (j.data || []).filter((p: any) => ALLOWED_DEX.test(p.relationships?.dex?.data?.id || ""));
  const ids = new Set<string>();
  for (const p of pools) {
    ids.add(p.relationships?.base_token?.data?.id);
    ids.add(p.relationships?.quote_token?.data?.id);
  }
  const out: Token[] = [];
  for (const t of j.included || []) {
    if (t.type !== "token" || !ids.has(t.id)) continue;
    const a = t.attributes;
    if (!isAddress(a.address) || /^0x0{40}$/.test(a.address)) continue;
    if (!a.symbol?.toLowerCase().includes(q.toLowerCase()) && !a.name?.toLowerCase().includes(q.toLowerCase())) continue;
    out.push({ address: getAddress(a.address), symbol: a.symbol, name: a.name, decimals: a.decimals ?? 18, logo: clean(a.image_url) });
  }
  return withLogos(out.slice(0, 12));
}

/** USD prices for a set of tokens, keyed by lowercase address. */
export async function prices(addrs: Address[]): Promise<Record<string, { usd?: number; logo?: string }>> {
  if (!addrs.length) return {};
  const j = await gt(`/tokens/multi/${addrs.map((a) => a.toLowerCase()).join(",")}`);
  const out: Record<string, { usd?: number; logo?: string }> = {};
  for (const t of j.data || []) {
    out[t.attributes.address.toLowerCase()] = {
      usd: t.attributes.price_usd ? Number(t.attributes.price_usd) : undefined,
      logo: clean(t.attributes.image_url),
    };
  }
  const miss = addrs.map((a) => a.toLowerCase()).filter((a) => !out[a]?.logo);
  if (miss.length) {
    const m = await dexLogos(miss).catch(() => ({} as Record<string, string>));
    for (const [a, logo] of Object.entries(m)) out[a] = { ...out[a], logo };
  }
  return out;
}
