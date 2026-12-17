import { useCallback, useEffect, useMemo, useState } from "react";
import { useConnectModal, useAccountModal } from "@rainbow-me/rainbowkit";
import { useAccount, useDisconnect, usePublicClient, useSwitchChain, useWalletClient } from "wagmi";
import { type Address, type PublicClient, type WalletClient } from "viem";
import { otcAbi, otcBytecode, whypeAbi } from "./abi";
import { USDC, WHYPE, elysium, otcAddress } from "./config";
import { ensureAllowance, ensureWrapped, eq, isPublic, send, useBalances, useBook, useTokens, type Counter, type Offer } from "./chain";
import type { Token } from "./tokens";
import { TokenPicker } from "./TokenPicker";
import { Swap } from "./Swap";
import { PaperCredit, PaperSummary } from "./Paper";
import { Markets } from "./Markets";
import { CopyAddr, Logo, Modal, TokenButton, TokenMark, UnlistedCheck, explorerTx, fmt, needsCheck, num, parse, pct, short, usd } from "./ui";

const VIEWS = ["otc", "swap", "lend", "borrow", "markets", "portfolio", "deploy"] as const;
type View = (typeof VIEWS)[number];

export type Ctx = {
  pc?: PublicClient;
  wc?: WalletClient;
  me?: Address;
  ready: boolean; // connected on Elysium
  tokens: Record<string, Token>;
  addToken: (t: Token) => void;
  bal: Record<string, bigint>;
  native: bigint;
  refresh: () => void;
  run: (label: string, fn: (step: (s: string) => void) => Promise<string | void>) => Promise<boolean>;
  connect: () => void;
  fee: Fee;
};
export type Fee = { bps: number; recipient?: Address; owner?: Address };

export default function App() {
  const [view, setView] = useState<View>(() => (VIEWS.includes(location.hash.slice(1) as View) ? (location.hash.slice(1) as View) : "otc"));
  useEffect(() => {
    const h = () => VIEWS.includes(location.hash.slice(1) as View) && setView(location.hash.slice(1) as View);
    window.addEventListener("hashchange", h);
    return () => window.removeEventListener("hashchange", h);
  }, []);
  const go = (v: View) => {
    history.replaceState(null, "", "#" + v);
    setView(v);
  };

  const { address, chainId, isConnected } = useAccount();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const pc = usePublicClient({ chainId: elysium.id }) as PublicClient | undefined;
  const { data: wc } = useWalletClient({ chainId: elysium.id });
  const ready = isConnected && chainId === elysium.id && !!wc;

  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 15000);
    return () => clearInterval(id);
  }, []);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const book = useBook(pc, tick);
  const { tokens, add } = useTokens(pc, book.offers, tick);
  const list = useMemo(() => Object.values(tokens), [tokens]);
  const { bal, native } = useBalances(pc, address, list, tick);

  const [fee, setFee] = useState<Fee>({ bps: 0 });
  useEffect(() => {
    const otc = otcAddress();
    if (!pc || !otc) return;
    Promise.all([
      pc.readContract({ address: otc, abi: otcAbi, functionName: "feeBps" }),
      pc.readContract({ address: otc, abi: otcAbi, functionName: "feeRecipient" }),
      pc.readContract({ address: otc, abi: otcAbi, functionName: "owner" }),
    ])
      .then(([b, r, o]) => setFee({ bps: Number(b), recipient: r as Address, owner: o as Address }))
      .catch(() => {});
  }, [pc, tick]);
  const [preset, setPreset] = useState<{ t: Token; n: number }>();

  const [toast, setToast] = useState<{ text: string; hash?: string; bad?: boolean }>();
  const [busy, setBusy] = useState<string>();
  const run: Ctx["run"] = async (label, fn) => {
    setBusy(label);
    try {
      const hash = await fn((s) => setBusy(s));
      setToast({ text: label + " done", hash: hash || undefined });
      refresh();
      return true;
    } catch (e: any) {
      const m = e?.shortMessage || e?.details || e?.message || "Something went wrong";
      setToast({ text: /reject|denied/i.test(m) ? "Cancelled in wallet" : m.slice(0, 160), bad: true });
      return false;
    } finally {
      setBusy(undefined);
    }
  };
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(undefined), 6000);
    return () => clearTimeout(id);
  }, [toast]);

  const { openConnectModal } = useConnectModal();
  const { openAccountModal } = useAccountModal();
  const doConnect = () => {
    if (isConnected && chainId !== elysium.id) return switchChain({ chainId: elysium.id });
    openConnectModal?.();
  };

  const ctx: Ctx = { pc, wc, me: address, ready, tokens, addToken: add, bal, native, refresh, run, connect: doConnect, fee };
  const usdcBal = bal[USDC.toLowerCase()];
  // Only the escrow owner sees the contract page (setFee is owner-only on-chain too).
  const isAdmin = !!address && eq(address, fee.owner);

  return (
    <div className="shell">
      <header>
        <a className="brand" href="#otc" onClick={() => go("otc")}>
          <svg width="34" height="22" viewBox="8 20 48 28" aria-hidden="true">
            <path d="M17,36 A15,15 0 0 1 47,36 Z" fill="#FFF7D6" />
            <rect x="9" y="41" width="46" height="5" fill="#EEF0EE" />
          </svg>
          equator
        </a>
        <nav>
          {(["otc", "swap", "lend", "borrow", "markets", "portfolio"] as View[]).map((v) => (
            <button key={v} aria-current={view === v ? "page" : undefined} onClick={() => go(v)}>
              {v === "otc" ? "OTC" : v[0].toUpperCase() + v.slice(1)}
              {(v === "lend" || v === "borrow") && <span className="soon">paper</span>}
            </button>
          ))}
        </nav>
        <div className="hr">
          <span className="net">Elysium</span>
          {ready && usdcBal !== undefined && <span className="bal">{fmt(usdcBal, 6, 2)} USDC</span>}
          {isConnected ? (
            chainId === elysium.id ? (
              <button className="wallet" onClick={() => (openAccountModal ? openAccountModal() : disconnect())} title="Account">
                <span className="dot" />
                {short(address)}
              </button>
            ) : (
              <button className="wallet warnb" onClick={doConnect}>
                Switch to Elysium
              </button>
            )
          ) : (
            <button className="wallet" onClick={doConnect}>
              <span className="dot" />
              Connect wallet
            </button>
          )}
        </div>
      </header>
      <main>
        {!book.addr && view !== "deploy" && (
          <div className="banner">
            <span>The escrow contract is not deployed yet. Trading turns on once it is.</span>
            <button className="sm" onClick={() => go("deploy")}>
              Open deploy page
            </button>
          </div>
        )}
        {book.error && <div className="banner bad">{book.error}</div>}
        {view === "otc" && <OTC ctx={ctx} offers={book.offers} counters={book.counters} preset={preset} />}
        {view === "swap" && <Swap ctx={ctx} />}
        {(view === "lend" || view === "borrow") && <PaperCredit ctx={ctx} kind={view} />}
        {view === "markets" && <Markets
            ctx={ctx}
            offers={book.offers}
            onTrade={(t) => {
              setPreset((p) => ({ t, n: (p?.n ?? 0) + 1 }));
              go("otc");
            }}
          />}
        {view === "portfolio" && <Portfolio ctx={ctx} offers={book.offers} counters={book.counters} />}
        {view === "deploy" && (isAdmin || !book.addr ? <Deploy ctx={ctx} /> : <OTC ctx={ctx} offers={book.offers} counters={book.counters} preset={preset} />)}
      </main>
      <footer>
        <span>Equator · peer-to-peer on Elysium</span>
        {book.addr && (
          <a href={`https://elysium.kinetiq.xyz/address/${book.addr}`} target="_blank" rel="noreferrer">
            Escrow {short(book.addr)}
          </a>
        )}
        {isAdmin && (
          <a href="#deploy" onClick={() => go("deploy")}>
            Contract
          </a>
        )}
        <a className="home" href="https://equator.markets">
          ← Back to equator.markets
        </a>
      </footer>
      {busy && <div className="busy">{busy}</div>}
      {toast && (
        <div className={"toast" + (toast.bad ? " bad" : "")}>
          {toast.text}
          {toast.hash && (
            <a href={explorerTx(toast.hash)} target="_blank" rel="noreferrer">
              View
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ OTC */

const live = (o: Offer) => o.open && Number(o.expiry) * 1000 > Date.now();
const ratio = (o: Offer, t: Record<string, Token>) => {
  const s = t[o.sellToken.toLowerCase()], b = t[o.buyToken.toLowerCase()];
  if (!s || !b) return undefined;
  return Number(o.buyAmount) / 10 ** b.decimals / (Number(o.sellAmount) / 10 ** s.decimals);
};
/** How far the offer's price sits from the market, from the maker's side (+ = maker asks more than market). */
const vsMarket = (o: Offer, t: Record<string, Token>) => {
  const s = t[o.sellToken.toLowerCase()], b = t[o.buyToken.toLowerCase()], r = ratio(o, t);
  if (!s?.priceUsd || !b?.priceUsd || r === undefined) return undefined;
  return (r / (s.priceUsd / b.priceUsd) - 1) * 100;
};
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function OTC({ ctx, offers, counters, preset }: { ctx: Ctx; offers: Offer[]; counters: Counter[]; preset?: { t: Token; n: number } }) {
  const T = ctx.tokens;
  const otc = otcAddress();
  const [sell, setSell] = useState<Token | undefined>(T[WHYPE.toLowerCase()]);
  const [buy, setBuy] = useState<Token | undefined>(T[USDC.toLowerCase()]);
  const [sellAmt, setSellAmt] = useState("");
  const [buyAmt, setBuyAmt] = useState("");
  const [hours, setHours] = useState("24");
  const [partial, setPartial] = useState(true);
  const [taker, setTaker] = useState("");
  const [picker, setPicker] = useState<"sell" | "buy" | "filter">();
  const [filter, setFilter] = useState<Token>();
  const [fillO, setFillO] = useState<Offer>();
  const [counterO, setCounterO] = useState<Offer>();

  // Arriving from Markets: ask for that token, pay with USDC (or HYPE when the token is USDC), and show its offers.
  useEffect(() => {
    if (!preset) return;
    const t = preset.t;
    setBuy(t);
    setSell(eq(t.address, USDC) ? T[WHYPE.toLowerCase()] : T[USDC.toLowerCase()]);
    setFilter(t);
    setSellAmt("");
    setBuyAmt("");
  }, [preset?.n]);

  // keep picked tokens fresh (prices and logos arrive later)
  const sellT = sell && T[sell.address.toLowerCase()], buyT = buy && T[buy.address.toLowerCase()];
  const sellRaw = sellT ? parse(sellAmt, sellT.decimals) : 0n;
  const buyRaw = buyT ? parse(buyAmt, buyT.decimals) : 0n;
  const mkt = sellT?.priceUsd && buyT?.priceUsd ? sellT.priceUsd / buyT.priceUsd : undefined;
  const price = sellRaw && buyRaw && sellT && buyT ? Number(buyAmt.replace(/,/g, "")) / Number(sellAmt.replace(/,/g, "")) : undefined;
  const prem = price && mkt ? (price / mkt - 1) * 100 : undefined;
  const sellBal = sellT ? (ctx.bal[sellT.address.toLowerCase()] ?? 0n) + (eq(sellT.address, WHYPE) ? ctx.native : 0n) : 0n;
  const takerOk = !taker.trim() || /^0x[0-9a-fA-F]{40}$/.test(taker.trim());
  const canPost = !!otc && ctx.ready && sellT && buyT && !eq(sellT.address, buyT.address) && sellRaw > 0n && buyRaw > 0n && takerOk && sellRaw <= sellBal;

  const atMarket = (p = 0) => {
    if (!mkt || !sellAmt) return;
    const v = Number(sellAmt.replace(/,/g, "")) * mkt * (1 + p / 100);
    setBuyAmt(String(+v.toPrecision(8)));
  };

  const post = () =>
    ctx.run("Offer posted", async (step) => {
      const pc = ctx.pc!, wc = ctx.wc!;
      await ensureWrapped(pc, wc, sellT!.address, sellRaw, step);
      await ensureAllowance(pc, wc, sellT!.address, otc!, sellRaw, step, sellT!.symbol);
      const exp = BigInt(Math.floor(Date.now() / 1000) + Number(hours) * 3600);
      const h = await send(
        pc,
        wc,
        {
          address: otc,
          abi: otcAbi,
          functionName: "createOffer",
          args: [sellT!.address, sellRaw, buyT!.address, buyRaw, (taker.trim() || "0x0000000000000000000000000000000000000000") as Address, exp, partial],
        },
        step,
        "Lock in escrow"
      );
      setSellAmt("");
      setBuyAmt("");
      return h;
    });

  const open = offers.filter(live).filter((o) => isPublic(o) || eq(o.taker, ctx.me) || eq(o.maker, ctx.me));
  const shown = filter ? open.filter((o) => eq(o.sellToken, filter.address) || eq(o.buyToken, filter.address)) : open;
  const mine = offers.filter((o) => eq(o.maker, ctx.me) && o.open);
  const incoming = counters.filter((c) => c.open && mine.some((o) => o.id === c.offerId));
  const myCounters = counters.filter((c) => c.open && eq(c.proposer, ctx.me));

  return (
    <>
      <div className="grid">
        <section className="card">
          <h2>Create offer</h2>
          <div className="field">
            <div className="top">
              <span>You lock in escrow</span>
              <span>
                Balance {sellT ? fmt(sellBal, sellT.decimals) : "–"}
                {sellT && sellBal > 0n && (
                  <button className="link" onClick={() => setSellAmt(fmt(sellBal, sellT.decimals, 8).replace(/,/g, ""))}>
                    Max
                  </button>
                )}
              </span>
            </div>
            <div className="row">
              <input inputMode="decimal" placeholder="0" value={sellAmt} onChange={(e) => setSellAmt(e.target.value)} aria-label="Amount to sell" />
              <TokenButton t={sellT} onClick={() => setPicker("sell")} />
            </div>
            <div className="sub">{sellT?.priceUsd && sellAmt ? usd(Number(sellAmt) * sellT.priceUsd) : ""}</div>
          </div>
          <button
            className="flip"
            aria-label="Swap sides"
            onClick={() => {
              setSell(buyT);
              setBuy(sellT);
              setSellAmt(buyAmt);
              setBuyAmt(sellAmt);
            }}
          >
            ⇅
          </button>
          <div className="field">
            <div className="top">
              <span>You ask for</span>
              <span>
                {mkt ? (
                  <>
                    <button className="link" onClick={() => atMarket(0)}>
                      Market
                    </button>
                    <button className="link" onClick={() => atMarket(1)}>
                      +1%
                    </button>
                    <button className="link" onClick={() => atMarket(3)}>
                      +3%
                    </button>
                  </>
                ) : (
                  "No market price"
                )}
              </span>
            </div>
            <div className="row">
              <input inputMode="decimal" placeholder="0" value={buyAmt} onChange={(e) => setBuyAmt(e.target.value)} aria-label="Amount to receive" />
              <TokenButton t={buyT} onClick={() => setPicker("buy")} />
            </div>
            <div className="sub">{buyT?.priceUsd && buyAmt ? usd(Number(buyAmt) * buyT.priceUsd) : ""}</div>
          </div>
          <div className="opts">
            <label>
              Expires in
              <select value={hours} onChange={(e) => setHours(e.target.value)}>
                <option value="1">1 hour</option>
                <option value="24">24 hours</option>
                <option value="168">7 days</option>
                <option value="720">30 days</option>
              </select>
            </label>
            <label className="chk">
              <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
              Allow partial fills
            </label>
            <label className="wide">
              Private taker (optional)
              <input placeholder="0x… only this wallet can fill" value={taker} onChange={(e) => setTaker(e.target.value)} spellCheck={false} />
            </label>
          </div>
          <div className="kv">
            <span>Your price</span>
            <b>
              {price && sellT && buyT ? `1 ${sellT.symbol} = ${num(price, 6)} ${buyT.symbol}` : "–"} {prem !== undefined && <span className="g">{pct(prem)}</span>}
            </b>
          </div>
          <div className="kv">
            <span>Market</span>
            <b>{mkt && sellT && buyT ? `${num(mkt, 6)} ${buyT.symbol}` : "–"}</b>
          </div>
          <div className="kv">
            <span>Platform fee</span>
            <b>{ctx.fee.bps ? `${ctx.fee.bps / 100}% of what you receive` : "None"}</b>
          </div>
          {ctx.fee.bps > 0 && buyRaw > 0n && buyT && (
            <div className="kv">
              <span>You receive</span>
              <b>
                {fmt(buyRaw - (buyRaw * BigInt(ctx.fee.bps)) / 10000n, buyT.decimals)} {buyT.symbol}
              </b>
            </div>
          )}
          <div className="kv last">
            <span>Refund</span>
            <b>Cancel any time</b>
          </div>
          {!ctx.ready ? (
            <button className="btn" onClick={ctx.connect}>
              Connect wallet
            </button>
          ) : (
            <button className="btn" disabled={!canPost} onClick={post}>
              {!otc
                ? "Escrow not deployed"
                : !sellT || !buyT
                ? "Pick both tokens"
                : sellRaw > sellBal
                ? `Not enough ${sellT.symbol}`
                : !takerOk
                ? "Check the taker address"
                : sellRaw && buyRaw
                ? `Lock ${sellAmt} ${sellT.symbol} and post`
                : "Enter amounts"}
            </button>
          )}
        </section>

        <section className="card">
          <h2>
            Open offers
            <small>
              <TokenButton t={filter} empty="All tokens" onClick={() => setPicker("filter")} />
              {filter && (
                <button className="link" onClick={() => setFilter(undefined)}>
                  All
                </button>
              )}
            </small>
          </h2>
          <Field offers={shown} T={T} me={ctx.me} onPick={setFillO} />
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Offer</th>
                  <th className="n">Price</th>
                  <th className="n">vs market</th>
                  <th>Maker</th>
                  <th className="n" />
                </tr>
              </thead>
              <tbody>
                {shown.map((o) => {
                  const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
                  const left = o.sellRemaining, due = (left * o.buyAmount) / o.sellAmount;
                  return (
                    <tr key={String(o.id)}>
                      <td>
                        <span className="pair">
                          <Logo t={s} />
                          <Logo t={b} />
                        </span>
                        <b>
                          {fmt(left, s?.decimals ?? 18)} {s?.symbol}
                        </b>
                        <TokenMark t={s} address={o.sellToken} />{" "}
                        for {fmt(due, b?.decimals ?? 18)} {b?.symbol}
                        <TokenMark t={b} address={o.buyToken} />
                        {!o.allowPartial && <span className="tag">all or nothing</span>}
                        {!isPublic(o) && <span className="tag">private</span>}
                        {eq(o.maker, ctx.me) && <span className="tag">yours</span>}
                      </td>
                      <td className="n">{num(ratio(o, T), 6)}</td>
                      <td className="n muted">{pct(vsMarket(o, T))}</td>
                      <td className="muted">{short(o.maker)}</td>
                      <td className="n">
                        {eq(o.maker, ctx.me) ? (
                          <button className="sm" onClick={() => ctx.run("Cancelled and refunded", (st) => send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "cancel", args: [o.id] }, st, "Cancel"))}>
                            Cancel
                          </button>
                        ) : (
                          <>
                            <button className="sm gold" onClick={() => setFillO(o)}>
                              Fill
                            </button>{" "}
                            <button className="sm" onClick={() => setCounterO(o)}>
                              Make an offer
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!shown.length && (
                  <tr>
                    <td colSpan={5} className="empty">
                      No open offers{filter ? ` for ${filter.symbol}` : ""} yet. Post the first one.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {(incoming.length > 0 || myCounters.length > 0 || mine.length > 0) && (
        <div className="lower">
          <section className="card">
            <h2>
              Offers made to you <small>Accept to swap at their price</small>
            </h2>
            {incoming.length ? (
              incoming.map((c) => {
                const o = offers.find((x) => x.id === c.offerId)!;
                const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
                const theirs = Number(c.buyAmount) / 10 ** (b?.decimals ?? 18) / (Number(c.sellAmount) / 10 ** (s?.decimals ?? 18));
                const yours = ratio(o, T);
                return (
                  <div className="act" key={String(c.id)}>
                    <i>↗</i>
                    <div>
                      {short(c.proposer)} offers {fmt(c.buyAmount, b?.decimals ?? 18)} {b?.symbol} for {fmt(c.sellAmount, s?.decimals ?? 18)} {s?.symbol}
                      <small>
                        {yours ? pct((theirs / yours - 1) * 100) + " vs your price" : ""} · expires {new Date(Number(c.expiry) * 1000).toLocaleString()}
                      </small>
                    </div>
                    <button className="sm gold" onClick={() => ctx.run("Counter-offer accepted", (st) => send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "acceptCounter", args: [c.id] }, st, "Accept"))}>
                      Accept
                    </button>
                  </div>
                );
              })
            ) : (
              <p className="empty">No counter-offers on your offers yet.</p>
            )}
          </section>
          <section className="card">
            <h2>
              Your counter-offers <small>Held in escrow until accepted or withdrawn</small>
            </h2>
            {myCounters.length ? (
              myCounters.map((c) => {
                const o = offers.find((x) => x.id === c.offerId)!;
                const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
                return (
                  <div className="act" key={String(c.id)}>
                    <i>⏳</i>
                    <div>
                      {fmt(c.buyAmount, b?.decimals ?? 18)} {b?.symbol} for {fmt(c.sellAmount, s?.decimals ?? 18)} {s?.symbol}
                      <TokenMark t={s} address={o.sellToken} />
                      <small>{o.open ? "Waiting for " + short(o.maker) : "Offer closed, withdraw your funds"}</small>
                    </div>
                    <button className="sm" onClick={() => ctx.run("Withdrawn", (st) => send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "withdrawCounter", args: [c.id] }, st, "Withdraw"))}>
                      Withdraw
                    </button>
                  </div>
                );
              })
            ) : (
              <p className="empty">You have no counter-offers out.</p>
            )}
          </section>
        </div>
      )}

      <TokenPicker
        open={!!picker}
        onClose={() => setPicker(undefined)}
        tokens={Object.values(T)}
        client={ctx.pc}
        onAdd={ctx.addToken}
        onPick={(t) => (picker === "sell" ? setSell(t) : picker === "buy" ? setBuy(t) : setFilter(t))}
      />
      {fillO && <FillModal ctx={ctx} o={fillO} onClose={() => setFillO(undefined)} />}
      {counterO && <CounterModal ctx={ctx} o={counterO} onClose={() => setCounterO(undefined)} />}
    </>
  );
}

/** Offers drawn around the market line: asks above, bids below, by distance from market. */
function Field({ offers, T, me, onPick }: { offers: Offer[]; T: Record<string, Token>; me?: Address; onPick: (o: Offer) => void }) {
  const pts = offers
    .map((o) => ({ o, p: vsMarket(o, T), usdv: (T[o.sellToken.toLowerCase()]?.priceUsd || 0) * (Number(o.sellRemaining) / 10 ** (T[o.sellToken.toLowerCase()]?.decimals ?? 18)) }))
    .filter((x) => x.p !== undefined);
  const maxV = Math.max(1, ...pts.map((x) => x.usdv));
  return (
    <div className="field-chart">
      <span className="side" style={{ top: 12 }}>
        Above market
      </span>
      <span className="side" style={{ bottom: 10 }}>
        Below market
      </span>
      <div className="mid" />
      <div className="midlbl">{pts.length ? `${pts.length} priced offer${pts.length > 1 ? "s" : ""}` : "Market"}</div>
      <div className="midsub">GeckoTerminal market price</div>
      {pts.map(({ o, p, usdv }, i) => (
        <button
          key={String(o.id)}
          className={"pill" + ((p as number) < 0 ? " b" : "") + (eq(o.maker, me) ? " me" : "")}
          style={{ left: `${28 + ((Number(o.id) * 37 + i * 11) % 64)}%`, top: `${50 - Math.max(-44, Math.min(44, (p as number) * 8))}%`, width: 28 + Math.round((usdv / maxV) * 80) }}
          title={`${pct(p)} vs market`}
          aria-label={`Offer ${o.id}, ${pct(p)} versus market`}
          onClick={() => onPick(o)}
        />
      ))}
    </div>
  );
}

function FillModal({ ctx, o, onClose }: { ctx: Ctx; o: Offer; onClose: () => void }) {
  const T = ctx.tokens, otc = otcAddress()!;
  const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
  const [amt, setAmt] = useState(fmt(o.sellRemaining, s?.decimals ?? 18, 8).replace(/,/g, ""));
  const take = o.allowPartial ? parse(amt, s?.decimals ?? 18) : o.sellRemaining;
  const due = take > 0n ? ceilDiv(take * o.buyAmount, o.sellAmount) : 0n;
  const have = (ctx.bal[o.buyToken.toLowerCase()] ?? 0n) + (eq(o.buyToken, WHYPE) ? ctx.native : 0n);
  const [checked, setChecked] = useState(false);
  const ok = take > 0n && take <= o.sellRemaining && due <= have && (checked || !needsCheck(o.sellToken, o.buyToken));
  const go = async () => {
    const done = await ctx.run("Filled", async (st) => {
      await ensureWrapped(ctx.pc!, ctx.wc!, o.buyToken, due, st);
      await ensureAllowance(ctx.pc!, ctx.wc!, o.buyToken, otc, due, st, b?.symbol || "token");
      return send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "fill", args: [o.id, take] }, st, "Swap through escrow");
    });
    if (done) onClose();
  };
  return (
    <Modal open onClose={onClose}>
      <h3>
        Buy {s?.symbol} for {b?.symbol}
      </h3>
      <p className="hint">
        From {short(o.maker)} at {num(ratio(o, T), 6)} {b?.symbol} each ({pct(vsMarket(o, T))} vs market)
      </p>
      <div className="field">
        <div className="top">
          <span>You get</span>
          <span>{o.allowPartial ? `Up to ${fmt(o.sellRemaining, s?.decimals ?? 18)}` : "All or nothing"}</span>
        </div>
        <div className="row">
          <input inputMode="decimal" value={amt} readOnly={!o.allowPartial} onChange={(e) => setAmt(e.target.value)} />
          <span className="tokbtn static">
            <Logo t={s} />
            {s?.symbol}
          </span>
        </div>
      </div>
      <div className="kv">
        <span>You pay</span>
        <b>
          {fmt(due, b?.decimals ?? 18)} {b?.symbol}
        </b>
      </div>
      <div className="kv last">
        <span>Your balance</span>
        <b>
          {fmt(have, b?.decimals ?? 18)} {b?.symbol}
        </b>
      </div>
      <UnlistedCheck tokens={[{ t: s, address: o.sellToken }, { t: b, address: o.buyToken }]} checked={checked} onCheck={setChecked} />
      <p className="hint">
        Both sides settle in one transaction. You approve {b?.symbol} first if needed.
        {ctx.fee.bps > 0 && ` The ${ctx.fee.bps / 100}% platform fee is paid by the seller, so you pay exactly the amount above.`}
      </p>
      <div className="opts">
        <button className="sm" onClick={onClose}>
          Close
        </button>
        <button className="sm gold" disabled={!ok || !ctx.ready} onClick={go}>
          {due > have ? `Not enough ${b?.symbol}` : "Confirm fill"}
        </button>
      </div>
    </Modal>
  );
}

function CounterModal({ ctx, o, onClose }: { ctx: Ctx; o: Offer; onClose: () => void }) {
  const T = ctx.tokens, otc = otcAddress()!;
  const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
  const [amt, setAmt] = useState(fmt(o.sellRemaining, s?.decimals ?? 18, 8).replace(/,/g, ""));
  const want = o.allowPartial ? parse(amt, s?.decimals ?? 18) : o.sellRemaining;
  const asked = want > 0n ? ceilDiv(want * o.buyAmount, o.sellAmount) : 0n;
  const [pay, setPay] = useState(() => {
    const v = Number(asked) / 10 ** (b?.decimals ?? 18);
    return String(+(v * 0.98).toPrecision(8));
  });
  const payRaw = parse(pay, b?.decimals ?? 18);
  const diff = asked ? (Number(payRaw) / Number(asked) - 1) * 100 : undefined;
  const [hours, setHours] = useState("24");
  const [checked, setChecked] = useState(false);
  const ok = want > 0n && want <= o.sellRemaining && payRaw > 0n && (checked || !needsCheck(o.sellToken, o.buyToken));
  const go = async () => {
    const done = await ctx.run("Offer sent", async (st) => {
      await ensureWrapped(ctx.pc!, ctx.wc!, o.buyToken, payRaw, st);
      await ensureAllowance(ctx.pc!, ctx.wc!, o.buyToken, otc, payRaw, st, b?.symbol || "token");
      const exp = BigInt(Math.min(Number(o.expiry), Math.floor(Date.now() / 1000) + Number(hours) * 3600));
      return send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "proposeCounter", args: [o.id, want, payRaw, exp] }, st, "Escrow your offer");
    });
    if (done) onClose();
  };
  return (
    <Modal open onClose={onClose}>
      <h3>Make an offer</h3>
      <p className="hint">
        {short(o.maker)} sells {fmt(o.sellRemaining, s?.decimals ?? 18)} {s?.symbol} for {fmt((o.sellRemaining * o.buyAmount) / o.sellAmount, b?.decimals ?? 18)} {b?.symbol}
      </p>
      <div className="opts">
        <label>
          {s?.symbol} you want
          <input inputMode="decimal" value={amt} readOnly={!o.allowPartial} onChange={(e) => setAmt(e.target.value)} />
        </label>
        <label>
          {b?.symbol} you offer
          <input inputMode="decimal" value={pay} onChange={(e) => setPay(e.target.value)} />
        </label>
        <label>
          Valid for
          <select value={hours} onChange={(e) => setHours(e.target.value)}>
            <option value="1">1 hour</option>
            <option value="24">24 hours</option>
            <option value="168">7 days</option>
          </select>
        </label>
        <div className="kv">
          <span>vs their price</span>
          <b className="g">{pct(diff)}</b>
        </div>
      </div>
      <UnlistedCheck tokens={[{ t: s, address: o.sellToken }, { t: b, address: o.buyToken }]} checked={checked} onCheck={setChecked} />
      <p className="hint">Your {b?.symbol} waits in escrow. The maker can accept and the swap settles at once, or you withdraw any time before that.</p>
      <div className="opts">
        <button className="sm" onClick={onClose}>
          Close
        </button>
        <button className="sm gold" disabled={!ok || !ctx.ready} onClick={go}>
          Send offer
        </button>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ Markets / Portfolio / Credit / Deploy */

function Portfolio({ ctx, offers, counters }: { ctx: Ctx; offers: Offer[]; counters: Counter[] }) {
  if (!ctx.me)
    return (
      <>
        <h1>Portfolio</h1>
        <p className="lede">Connect a wallet to see balances, offers in escrow and counter-offers.</p>
        <button className="btn narrow" onClick={ctx.connect}>
          Connect wallet
        </button>
      </>
    );
  const T = ctx.tokens;
  const rows = Object.values(T).map((t) => ({ t, b: ctx.bal[t.address.toLowerCase()] ?? 0n }));
  const hype = T[WHYPE.toLowerCase()];
  const val = (t: Token, b: bigint) => (t.priceUsd || 0) * (Number(b) / 10 ** t.decimals);
  const mine = offers.filter((o) => eq(o.maker, ctx.me) && o.open);
  const escrow = mine.reduce((s, o) => s + val(T[o.sellToken.toLowerCase()] || ({ decimals: 18 } as Token), o.sellRemaining), 0);
  const total = rows.reduce((s, r) => s + val(r.t, r.b), 0) + (hype ? val(hype, ctx.native) : 0) + escrow;
  const whype = ctx.bal[WHYPE.toLowerCase()] ?? 0n;
  return (
    <div className="grid wide-left">
      <div>
        <section className="card">
          <div className="muted">Net value</div>
          <div className="big">
            {usd(total) || "$0"}
            <small>incl. {usd(escrow) || "$0"} in escrow</small>
          </div>
        </section>
        <section className="card mt">
          <h2>Wallet</h2>
          <table>
            <tbody>
              <tr>
                <td>
                  <Logo t={hype} /> <b>HYPE</b> <span className="muted">native, for gas</span>
                </td>
                <td className="n">{fmt(ctx.native, 18)}</td>
                <td className="n muted">{hype ? usd(val(hype, ctx.native)) : ""}</td>
              </tr>
              {rows
                .filter((r) => r.b > 0n)
                .map(({ t, b }) => (
                  <tr key={t.address}>
                    <td>
                      <Logo t={t} /> <b>{eq(t.address, WHYPE) ? "WHYPE" : t.symbol}</b>
                    </td>
                    <td className="n">{fmt(b, t.decimals)}</td>
                    <td className="n muted">{usd(val(t, b))}</td>
                  </tr>
                ))}
            </tbody>
          </table>
          {whype > 0n && (
            <button
              className="sm mt"
              onClick={() => ctx.run("Unwrapped to HYPE", (st) => send(ctx.pc!, ctx.wc!, { address: WHYPE, abi: whypeAbi, functionName: "withdraw", args: [whype] }, st, "Unwrap"))}
            >
              Unwrap {fmt(whype, 18)} WHYPE to HYPE
            </button>
          )}
        </section>
      </div>
      <section className="card">
        <h2>In escrow</h2>
        {mine.length ? (
          mine.map((o) => {
            const s = T[o.sellToken.toLowerCase()], b = T[o.buyToken.toLowerCase()];
            return (
              <div className="act" key={String(o.id)}>
                <i>
                  <Logo t={s} />
                </i>
                <div>
                  Selling {fmt(o.sellRemaining, s?.decimals ?? 18)} {s?.symbol} for {b?.symbol}
                  <small>
                    {Number(o.expiry) * 1000 < Date.now() ? "Expired, cancel to refund" : "Expires " + new Date(Number(o.expiry) * 1000).toLocaleString()} ·{" "}
                    {counters.filter((c) => c.open && c.offerId === o.id).length} counter-offers
                  </small>
                </div>
              </div>
            );
          })
        ) : (
          <p className="empty">Nothing in escrow.</p>
        )}
        <PaperSummary />
      </section>
    </div>
  );
}

function Deploy({ ctx }: { ctx: Ctx }) {
  const cur = otcAddress();
  const [addr, setAddr] = useState<string>();
  const deploy = () =>
    ctx.run("Escrow deployed", async (step) => {
      step("Deploy EquatorOTC…");
      const hash = await ctx.wc!.deployContract({ abi: otcAbi as any, bytecode: otcBytecode, args: [ctx.me!], account: ctx.wc!.account!, chain: ctx.wc!.chain });
      step("Deploy: confirming");
      const r = await ctx.pc!.waitForTransactionReceipt({ hash });
      if (!r.contractAddress) throw new Error("Deploy failed");
      try {
        localStorage.setItem("equator.otc", r.contractAddress);
      } catch {}
      setAddr(r.contractAddress);
      return hash;
    });
  return (
    <>
      <h1>{cur ? "Escrow contract" : "Deploy the escrow"}</h1>
      <p className="lede">Deploys EquatorOTC to Elysium mainnet from the connected wallet. That wallet becomes the owner, which can only pause new offers or set a fee of at most 0.5%. It can never touch escrowed funds.</p>
      <section className="card narrowcard">
        <div className="kv">
          <span>Network</span>
          <b>Elysium mainnet (99901)</b>
        </div>
        <div className="kv">
          <span>Owner</span>
          <b>{ctx.me ? short(ctx.me) : "Connect a wallet"}</b>
        </div>
        <div className="kv">
          <span>Estimated cost</span>
          <b>under 0.005 HYPE</b>
        </div>
        <div className="kv last">
          <span>Current escrow</span>
          <b>{cur ? short(cur) : "None yet"}</b>
        </div>
        {cur ? null : !ctx.ready ? (
          <button className="btn" onClick={ctx.connect}>
            Connect deployer wallet
          </button>
        ) : (
          <button className="btn" onClick={deploy}>
            Deploy EquatorOTC
          </button>
        )}
        {addr && (
          <p className="ok">
            Deployed at <code>{addr}</code>. This browser uses it now. Send the address to the team to make it live for everyone.
          </p>
        )}
      </section>
      {cur && <FeeAdmin ctx={ctx} otc={cur} />}
    </>
  );
}

function FeeAdmin({ ctx, otc }: { ctx: Ctx; otc: Address }) {
  const f = ctx.fee;
  const [pctStr, setPct] = useState("0.25");
  const [to, setTo] = useState("");
  const bps = Math.round(Number(pctStr) * 100);
  const dest = (to.trim() || f.recipient || ctx.me || "") as Address;
  const isOwner = eq(ctx.me, f.owner);
  const valid = Number.isFinite(bps) && bps >= 0 && bps <= 50 && /^0x[0-9a-fA-F]{40}$/.test(dest);
  const save = () =>
    ctx.run("Fee updated", (st) => send(ctx.pc!, ctx.wc!, { address: otc, abi: otcAbi, functionName: "setFee", args: [bps, dest] }, st, "Set fee"));
  return (
    <section className="card narrowcard mt">
      <h2>Platform fee</h2>
      <p className="hint">Taken from what the seller receives, in the token they receive, on every fill and accepted counter-offer. The contract caps it at 0.5%.</p>
      <div className="kv">
        <span>Current fee</span>
        <b>{f.bps / 100}%</b>
      </div>
      <div className="kv">
        <span>Fee wallet</span>
        <b>{f.recipient ? short(f.recipient) : "–"}</b>
      </div>
      <div className="kv last">
        <span>Owner</span>
        <b>{f.owner ? short(f.owner) : "–"}</b>
      </div>
      {isOwner ? (
        <>
          <div className="opts">
            <label>
              New fee (%)
              <input inputMode="decimal" value={pctStr} onChange={(e) => setPct(e.target.value)} />
            </label>
            <label>
              Fee wallet (optional)
              <input placeholder={f.recipient ? short(f.recipient) : "0x…"} value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} />
            </label>
          </div>
          <button className="btn" disabled={!ctx.ready || !valid} onClick={save}>
            {bps > 50 ? "Max is 0.5%" : `Set fee to ${bps / 100}%`}
          </button>
        </>
      ) : (
        <p className="hint">Connect the owner wallet to change the fee.</p>
      )}
    </section>
  );
}
