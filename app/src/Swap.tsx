import { useEffect, useMemo, useState } from "react";
import { getAddress } from "viem";
import type { Ctx } from "./App";
import { USDC, WHYPE } from "./config";
import { ensureAllowance, eq } from "./chain";
import { NATIVE, SWAP_FEE_BPS, getQuote, swapEnabled, type Quote } from "./swap";
import type { Token } from "./tokens";
import { TokenPicker } from "./TokenPicker";
import { TokenButton, fmt, num, parse, usd } from "./ui";

export function Swap({ ctx }: { ctx: Ctx }) {
  const T = ctx.tokens;
  const hypeNative: Token = useMemo(() => ({ ...(T[WHYPE.toLowerCase()] as Token), address: getAddress(NATIVE), symbol: "HYPE", name: "HYPE" }), [T]);
  const all = useMemo(() => [hypeNative, ...Object.values(T).map((t) => (eq(t.address, WHYPE) ? { ...t, symbol: "WHYPE", name: "Wrapped HYPE" } : t))], [T, hypeNative]);
  const fresh = (t?: Token) => (t ? all.find((x) => eq(x.address, t.address)) || t : undefined);

  const [sell, setSell] = useState<Token | undefined>(hypeNative);
  const [buy, setBuy] = useState<Token | undefined>(T[USDC.toLowerCase()]);
  const [amt, setAmt] = useState("");
  const [slip, setSlip] = useState(1);
  const [picker, setPicker] = useState<"sell" | "buy">();
  const [q, setQ] = useState<Quote>();
  const [err, setErr] = useState<string>();
  const [loading, setLoading] = useState(false);

  const s = fresh(sell), b = fresh(buy);
  const raw = s ? parse(amt, s.decimals) : 0n;
  const bal = s ? (eq(s.address, NATIVE) ? ctx.native : ctx.bal[s.address.toLowerCase()] ?? 0n) : 0n;

  useEffect(() => {
    setQ(undefined);
    setErr(undefined);
    if (!s || !b || raw === 0n || eq(s.address, b.address) || !swapEnabled) return;
    const id = setTimeout(async () => {
      setLoading(true);
      try {
        setQ(await getQuote({ sellToken: s.address, buyToken: b.address, sellAmount: raw, taker: ctx.me, slippageBps: slip * 100, firm: false }));
      } catch (e: any) {
        setErr(e?.message || "No quote");
      } finally {
        setLoading(false);
      }
    }, 400);
    return () => clearTimeout(id);
  }, [s?.address, b?.address, raw, slip, ctx.me]);

  const out = q && b ? Number(q.buyAmount) / 10 ** b.decimals : undefined;
  const rate = out && amt ? out / Number(amt) : undefined;

  const doSwap = () =>
    ctx.run("Swapped", async (step) => {
      step("Getting a firm quote…");
      const firm = await getQuote({ sellToken: s!.address, buyToken: b!.address, sellAmount: raw, taker: ctx.me, slippageBps: slip * 100, firm: true });
      if (!firm.tx) throw new Error("Quote came back without a transaction");
      if (firm.spender && !eq(s!.address, NATIVE)) await ensureAllowance(ctx.pc!, ctx.wc!, s!.address, firm.spender, raw, step, s!.symbol);
      step("Swap…");
      const hash = await ctx.wc!.sendTransaction({ to: firm.tx.to, data: firm.tx.data, value: firm.tx.value, gas: firm.tx.gas, account: ctx.wc!.account!, chain: ctx.wc!.chain });
      step("Swap: confirming");
      const r = await ctx.pc!.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error("Swap reverted, price likely moved. Try again or raise slippage.");
      setAmt("");
      return hash;
    });

  return (
    <div className="swapwrap">
      <section className="card swapcard">
        <h2>
          Swap <small>Best route across Elysium DEXs</small>
        </h2>
        <div className="field">
          <div className="top">
            <span>You sell</span>
            <span>
              Balance {s ? fmt(bal, s.decimals) : "–"}
              {s && bal > 0n && (
                <button className="link" onClick={() => setAmt(fmt(eq(s.address, NATIVE) && bal > 10n ** 16n ? bal - 10n ** 16n : bal, s.decimals, 8).replace(/,/g, ""))}>
                  Max
                </button>
              )}
            </span>
          </div>
          <div className="row">
            <input inputMode="decimal" placeholder="0" value={amt} onChange={(e) => setAmt(e.target.value)} aria-label="Amount to sell" />
            <TokenButton t={s} onClick={() => setPicker("sell")} />
          </div>
          <div className="sub">{s?.priceUsd && amt ? usd(Number(amt) * s.priceUsd) : ""}</div>
        </div>
        <button
          className="flip"
          aria-label="Flip"
          onClick={() => {
            setSell(b);
            setBuy(s);
            setAmt(out ? String(+out.toPrecision(8)) : "");
          }}
        >
          ⇅
        </button>
        <div className="field">
          <div className="top">
            <span>You receive</span>
            <span>{loading ? "Finding the best route…" : q?.sources.length ? "via " + q.sources.slice(0, 3).join(", ") : ""}</span>
          </div>
          <div className="row">
            <input readOnly value={out !== undefined ? num(out, 6) : ""} placeholder="0" aria-label="Amount to receive" />
            <TokenButton t={b} onClick={() => setPicker("buy")} />
          </div>
          <div className="sub">{b?.priceUsd && out ? usd(out * b.priceUsd) : ""}</div>
        </div>
        <div className="kv">
          <span>Rate</span>
          <b>{rate && s && b ? `1 ${s.symbol} = ${num(rate, 6)} ${b.symbol}` : "–"}</b>
        </div>
        <div className="kv">
          <span>Minimum received</span>
          <b>{q && b ? `${fmt(q.minBuyAmount, b.decimals)} ${b.symbol}` : "–"}</b>
        </div>
        <div className="kv">
          <span>Equator fee</span>
          <b>{(SWAP_FEE_BPS / 100).toFixed(2)}%{q && b && q.fee ? ` · ${fmt(q.fee, b.decimals)} ${b.symbol}` : ""}</b>
        </div>
        <div className="kv last">
          <span>Slippage</span>
          <span className="seg">
            {[0.5, 1, 3].map((v) => (
              <button key={v} className={slip === v ? "on" : ""} onClick={() => setSlip(v)}>
                {v}%
              </button>
            ))}
          </span>
        </div>
        {err && <p className="warn">{err}</p>}
        {!swapEnabled ? (
          <button className="btn" disabled>
            Swap is waiting for its API key
          </button>
        ) : !ctx.ready ? (
          <button className="btn" onClick={ctx.connect}>
            Connect wallet
          </button>
        ) : (
          <button className="btn" disabled={!q || raw > bal || loading} onClick={doSwap}>
            {raw > bal ? `Not enough ${s?.symbol}` : !raw ? "Enter an amount" : loading ? "Quoting…" : `Swap ${s?.symbol} for ${b?.symbol}`}
          </button>
        )}
      </section>
      <TokenPicker
        open={!!picker}
        onClose={() => setPicker(undefined)}
        tokens={all}
        client={ctx.pc}
        onAdd={ctx.addToken}
        onPick={(t) => (picker === "sell" ? setSell(t) : setBuy(t))}
      />
    </div>
  );
}
