import { useEffect, useState } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { ALLOWED_DEX, USDC, WHYPE } from "./config";
import { eq, type Offer } from "./chain";
import { DEFAULT_TOKENS, gt, lookupToken, saveToken, searchTokens, withLogos, type Token } from "./tokens";
import type { Ctx } from "./App";
import { CopyAddr, Logo, pct, short, usd } from "./ui";

const MAX = 15;
const REFRESH_MS = 60_000;
// GeckoTerminal rate-limits bursts; keep the last good 24h change rather than flashing a dash.
const lastChange: Record<string, number | undefined> = {};

type Row = Token & { change?: number; volume?: number; liquidity?: number; trending?: boolean };

const clean = (u?: string | null) => (u && !u.includes("missing") ? u : undefined);
const addrOf = (id?: string) => (id ? id.replace(/^elysium_/, "") : "");
const n = (v: any) => (v === null || v === undefined || v === "" ? undefined : Number(v));


const CACHE = "equator.markets.v1";
const cached = (): Row[] | undefined => {
  try {
    const r = JSON.parse(localStorage.getItem(CACHE) || "null");
    return Array.isArray(r) && r.length ? r : undefined;
  } catch {
    return undefined;
  }
};

/** Same rows from DexScreener, used when GeckoTerminal is rate-limiting. */
async function loadFromDex(): Promise<Row[]> {
  const base: Row[] = (cached() || DEFAULT_TOKENS.map((t) => ({ ...t, trending: false }))).map((t) => ({
    ...t,
    logo: t.logo || DEFAULT_TOKENS.find((d) => eq(d.address, t.address))?.logo,
  }));
  const r = await fetch(`https://api.dexscreener.com/tokens/v1/elysium/${base.map((t) => t.address.toLowerCase()).join(",")}`);
  if (!r.ok) throw new Error(`DexScreener ${r.status}`);
  const pairs: any[] = await r.json();
  return withLogos(
    base.map((t) => {
      const mine = pairs.filter((p) => eq(p?.baseToken?.address, t.address));
      if (!mine.length) return t;
      const top = mine.reduce((a, b) => ((b.liquidity?.usd || 0) > (a.liquidity?.usd || 0) ? b : a));
      return {
        ...t,
        priceUsd: n(top.priceUsd) ?? t.priceUsd,
        change: n(top.priceChange?.h24) ?? t.change,
        volume: mine.reduce((v, p) => v + (p.volume?.h24 || 0), 0),
        liquidity: mine.reduce((v, p) => v + (p.liquidity?.usd || 0), 0),
        logo: t.logo || top.info?.imageUrl,
      };
    })
  );
}

async function loadTrending(): Promise<Row[]> {
  let rows: Row[];
  partial = false;
  try {
    rows = await loadFromGecko();
  } catch {
    partial = true;
    rows = await loadFromDex();
  }
  // Never shrink a full list to the pinned four just because one request was rate-limited.
  const prev = cached();
  if (partial && prev && prev.length > rows.length) {
    const have = new Set(rows.map((r) => r.address.toLowerCase()));
    rows = [...rows, ...prev.filter((r) => !have.has(r.address.toLowerCase()))].slice(0, MAX);
  }
  if (partial) throw Object.assign(new Error("partial"), { rows });
  try {
    localStorage.setItem(CACHE, JSON.stringify(rows));
  } catch {}
  return rows;
}

/** Pinned majors first, then whatever is trending on Elysium right now (Uniswap and Montra pools only). */
let partial = false;
async function loadFromGecko(): Promise<Row[]> {
  const order: string[] = DEFAULT_TOKENS.map((t) => t.address.toLowerCase());
  const changeFrom: Record<string, number | undefined> = {};
  const skip = new Set([WHYPE.toLowerCase(), USDC.toLowerCase(), "0x0000000000000000000000000000000000000000"]);

  const tp = await gt(`/trending_pools?include=base_token&page=1`).catch(() => {
    partial = true;
    return { data: [] };
  });
  if (partial) for (const r of cached() || []) if (order.length < MAX && !order.includes(r.address.toLowerCase())) order.push(r.address.toLowerCase());
  for (const p of tp.data || []) {
    if (!ALLOWED_DEX.test(p.relationships?.dex?.data?.id || "")) continue;
    const a = addrOf(p.relationships?.base_token?.data?.id).toLowerCase();
    if (!isAddress(a) || skip.has(a)) continue;
    if (!order.includes(a)) order.push(a);
    if (changeFrom[a] === undefined) changeFrom[a] = n(p.attributes?.price_change_percentage?.h24);
    if (order.length >= MAX) break;
  }

  const j = await gt(`/tokens/multi/${order.join(",")}?include=top_pools`);
  const pools: any[] = (j.included || []).filter((x: any) => x.type === "pool");
  const byAddr: Record<string, Row> = {};
  for (const t of j.data || []) {
    const a = t.attributes;
    const key = a.address.toLowerCase();
    const base = pools.find((p) => addrOf(p.relationships?.base_token?.data?.id).toLowerCase() === key);
    const pinned = DEFAULT_TOKENS.find((d) => eq(d.address, key));
    byAddr[key] = {
      address: getAddress(a.address),
      symbol: pinned?.symbol || a.symbol,
      name: pinned?.name || a.name,
      decimals: a.decimals ?? 18,
      logo: pinned?.logo || clean(a.image_url),
      priceUsd: n(a.price_usd),
      volume: n(a.volume_usd?.h24),
      liquidity: n(a.total_reserve_in_usd),
      change: changeFrom[key] ?? n(base?.attributes?.price_change_percentage?.h24),
      trending: !pinned,
    };
  }
  // HYPE is usually the quote side of its pools; read its change from a pool where it is the base.
  const h = byAddr[WHYPE.toLowerCase()];
  if (h && h.change === undefined) {
    const p = await gt(`/tokens/${WHYPE.toLowerCase()}/pools?page=1`).catch(() => ({ data: [] }));
    const b = (p.data || []).find((x: any) => eq(addrOf(x.relationships?.base_token?.data?.id), WHYPE));
    h.change = n(b?.attributes?.price_change_percentage?.h24) ?? lastChange[WHYPE.toLowerCase()];
  }
  for (const r of Object.values(byAddr)) {
    const k = r.address.toLowerCase();
    if (r.change === undefined) r.change = lastChange[k];
    else lastChange[k] = r.change;
  }
  return withLogos(order.map((a) => byAddr[a]).filter(Boolean));
}

export function Markets({ ctx, offers, onTrade }: { ctx: Ctx; offers: Offer[]; onTrade: (t: Token) => void }) {
  const [rows, setRows] = useState<Row[] | undefined>(cached);
  const [err, setErr] = useState<string>();
  const [at, setAt] = useState<Date>();

  useEffect(() => {
    let dead = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = (): Promise<void> =>
      loadTrending()
        .then((r) => {
          if (dead) return;
          setRows(r);
          setErr(undefined);
          setAt(new Date());
        })
        .catch((e) => {
          if (dead) return;
          if (e?.rows?.length) setRows(e.rows);
          setErr(e?.message || "Could not load markets");
          retry = setTimeout(load, 15_000);
        });
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      dead = true;
      clearInterval(id);
      clearTimeout(retry);
    };
  }, []);

  const live = (o: Offer) => o.open && o.sellRemaining > 0n && Number(o.expiry) * 1000 > Date.now();
  const count = (a: Address) => offers.filter(live).filter((o) => eq(o.sellToken, a) || eq(o.buyToken, a)).length;
  const trade = (t: Token) => {
    saveToken(t);
    ctx.addToken(t);
    onTrade(t);
  };

  return (
    <>
      <h1>Markets</h1>
      <p className="lede">What is moving on Elysium right now. Pick a market to open an OTC ticket for it, or search any token below.</p>

      <section className="card scroll">
        <h2>
          Trending markets
          <small>{err ? <span className="muted">{rows ? "Reconnecting, showing last prices" : "Market data is busy, retrying…"}</span> : at ? `Live · updated ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Loading…"}</small>
        </h2>
        <table className="mkt">
          <thead>
            <tr>
              <th className="rk">#</th>
              <th>Token</th>
              <th className="n">Price</th>
              <th className="n">24h</th>
              <th className="n hide-s">Volume 24h</th>
              <th className="n hide-s">Liquidity</th>
              <th className="n hide-s">Open offers</th>
              <th className="n" />
            </tr>
          </thead>
          <tbody>
            {!rows &&
              Array.from({ length: 8 }).map((_, i) => (
                <tr key={i} className="skel">
                  <td colSpan={8}>
                    <span />
                  </td>
                </tr>
              ))}
            {rows?.map((t, i) => (
              <tr key={t.address} className="click" onClick={() => trade(t)}>
                <td className="rk muted">{i + 1}</td>
                <td>
                  <span className="tcell">
                    <Logo t={t} size={30} />
                    <span>
                      <span>
                        <b>{t.symbol}</b>
                        {t.trending && <span className="hot">Trending</span>}
                      </span>
                      <small className="muted">
                        {t.name} · {short(t.address)} <CopyAddr a={t.address} />
                      </small>
                    </span>
                  </span>
                </td>
                <td className="n">{usd(t.priceUsd) || "–"}</td>
                <td className={"n " + (t.change === undefined ? "muted" : t.change >= 0 ? "up" : "down")}>{t.change === undefined ? "–" : pct(t.change)}</td>
                <td className="n hide-s">{compact(t.volume)}</td>
                <td className="n hide-s">{compact(t.liquidity)}</td>
                <td className="n hide-s">{count(t.address)}</td>
                <td className="n">
                  <button
                    className="sm gold"
                    onClick={(e) => {
                      e.stopPropagation();
                      trade(t);
                    }}
                  >
                    Trade
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="divider" />

      <SearchMarkets ctx={ctx} onTrade={trade} />
    </>
  );
}

function SearchMarkets({ ctx, onTrade }: { ctx: Ctx; onTrade: (t: Token) => void }) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<Token[]>([]);
  const [msg, setMsg] = useState<string>();

  useEffect(() => {
    setMsg(undefined);
    const s = q.trim();
    if (!s) return setFound([]);
    const id = setTimeout(async () => {
      setBusy(true);
      try {
        if (isAddress(s)) {
          if (!ctx.pc) throw new Error("Connecting to Elysium…");
          const r = await lookupToken(ctx.pc, s);
          if (r.tradable) setFound([r.token]);
          else {
            setFound([]);
            setMsg(`${r.token.symbol}: ${r.reason}`);
          }
        } else if (s.length >= 2) {
          const local = Object.values(ctx.tokens).filter((t) => t.symbol.toLowerCase().includes(s.toLowerCase()) || t.name.toLowerCase().includes(s.toLowerCase()));
          const remote = await searchTokens(s).catch(() => []);
          const seen = new Set(local.map((t) => t.address.toLowerCase()));
          setFound([...local, ...remote.filter((t) => !seen.has(t.address.toLowerCase()))]);
        }
      } catch (e: any) {
        setFound([]);
        setMsg(e?.message || "Lookup failed");
      } finally {
        setBusy(false);
      }
    }, 350);
    return () => clearTimeout(id);
  }, [q, ctx.pc]);

  return (
    <section className="card">
      <h2>Search markets</h2>
      <div className="msearch">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input placeholder="Search a token name or ticker, or paste a contract address" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
        {q && (
          <button className="link" onClick={() => setQ("")}>
            Clear
          </button>
        )}
      </div>
      <p className="hint">Any Elysium token with a Uniswap or Montra pool can trade here.</p>
      <div className="toklist">
        {found.map((t) => (
          <div key={t.address} className="tokrow static mrow">
            <Logo t={t} size={32} />
            <span className="tn">
              <b>{t.symbol}</b>
              <small>
                {t.name} · {short(t.address)} <CopyAddr a={t.address} />
              </small>
            </span>
            <span className="tp">{usd(t.priceUsd)}</span>
            <button className="sm gold" onClick={() => onTrade(t)}>
              Trade
            </button>
          </div>
        ))}
        {busy && <p className="hint">Looking it up…</p>}
        {msg && <p className="warn">{msg}</p>}
        {!busy && !found.length && !msg && q.trim().length >= 2 && <p className="hint">Nothing found. Try pasting the contract address.</p>}
      </div>
    </section>
  );
}

function compact(v?: number) {
  if (v === undefined || !isFinite(v)) return "–";
  return "$" + Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
}
