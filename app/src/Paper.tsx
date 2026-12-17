import { useEffect, useMemo, useRef, useState } from "react";
import type { Ctx } from "./App";
import { WHYPE } from "./config";
import { Logo, num } from "./ui";

/* Paper market for Lend and Borrow. Nothing touches the chain: balances, orders and loans live in
   this browser. Rounds close every few seconds with one clearing rate, as in the design. */

const ROUND_MS = 4000;
const GENESIS = Date.UTC(2026, 10, 28, 12);
const LTV = 0.63; // borrow limit
const LIQ = 0.8; // liquidation threshold
const KEY = "equator.paper.v1";

type Lend = { id: number; amount: number; rate: number; round: number; at: number; borrowers: number };
type Loan = { id: number; amount: number; collateral: number; rate: number; round: number; at: number };
type Pending = { kind: "lend" | "borrow"; amount: number; minRate?: number; collateral?: number; round: number };
type State = { usdc: number; hype: number; lends: Lend[]; loans: Loan[]; pending?: Pending; log: { t: string; s: string }[] };

const fresh = (): State => ({ usdc: 50000, hype: 1000, lends: [], loans: [], log: [{ t: "Paper account opened", s: "50,000 USDC and 1,000 HYPE to play with" }] });

const roundAt = (t: number) => Math.floor((t - GENESIS) / ROUND_MS);
/** Smooth, repeatable clearing rate per round, between about 7% and 10%. */
const rateFor = (r: number) => 8.4 + 0.9 * Math.sin(r / 23) + 0.35 * Math.sin(r / 5.3) + 0.15 * Math.sin(r * 1.7);
const matchedFor = (r: number) => 2.4 + 0.5 * Math.sin(r / 11) + 0.2 * Math.cos(r / 3.1); // millions

function usePaper() {
  const [s, setS] = useState<State>(() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) || "") as State;
    } catch {
      return fresh();
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {}
  }, [s]);
  return [s, setS] as const;
}

function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const accrued = (amount: number, rate: number, at: number, now: number) => (amount * (rate / 100) * (now - at)) / (365 * 24 * 3600 * 1000);
const money = (n: number, d = 2) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

export function PaperCredit({ ctx, kind }: { ctx: Ctx; kind: "lend" | "borrow" }) {
  const [s, setS] = usePaper();
  const now = useNow();
  const round = roundAt(now);
  const rate = rateFor(round);
  const left = ROUND_MS - ((now - GENESIS) % ROUND_MS);
  const hypeT = ctx.tokens[WHYPE.toLowerCase()];
  const usdcT = Object.values(ctx.tokens).find((t) => t.symbol === "USDC");
  const px = hypeT?.priceUsd || 64.6;

  // settle a pending order when its round closes
  const last = useRef(round);
  useEffect(() => {
    if (round === last.current) return;
    last.current = round;
    setS((st) => {
      const p = st.pending;
      if (!p || round <= p.round) return st;
      const r = rateFor(round - 1);
      if (p.kind === "lend") {
        if (p.minRate && r < p.minRate) return st; // waits for a round that clears at or above the floor
        const borrowers = 2 + (round % 5);
        return {
          ...st,
          pending: undefined,
          lends: [...st.lends, { id: Date.now(), amount: p.amount, rate: r, round: round - 1, at: Date.now(), borrowers }],
          log: [...st.log, { t: `Lent ${money(p.amount)} USDC`, s: `At ${r.toFixed(2)}%, matched with ${borrowers} borrowers · round ${(round - 1).toLocaleString()}` }],
        };
      }
      return {
        ...st,
        pending: undefined,
        usdc: st.usdc + p.amount,
        loans: [...st.loans, { id: Date.now(), amount: p.amount, collateral: p.collateral!, rate: r, round: round - 1, at: Date.now() }],
        log: [...st.log, { t: `Borrowed ${money(p.amount)} USDC`, s: `Against ${num(p.collateral!, 2)} HYPE at ${r.toFixed(2)}% · round ${(round - 1).toLocaleString()}` }],
      };
    });
  }, [round]);

  const reset = () => setS(fresh());

  return (
    <>
      <div className="banner">
        <span>
          <b className="g">Paper market.</b> Lending and borrowing launch soon. This runs on paper funds in your browser, with real HYPE prices. Paper balance:{" "}
          <b>{money(s.usdc)} USDC</b> · <b>{num(s.hype, 2)} HYPE</b>
        </span>
        <button className="sm" onClick={reset}>
          Reset paper account
        </button>
      </div>
      {kind === "lend" ? (
        <LendView s={s} setS={setS} now={now} round={round} rate={rate} left={left} usdcT={usdcT} />
      ) : (
        <BorrowView s={s} setS={setS} now={now} round={round} rate={rate} left={left} px={px} hypeT={hypeT} usdcT={usdcT} />
      )}
    </>
  );
}

type ViewProps = { s: State; setS: (f: (s: State) => State) => void; now: number; round: number; rate: number; left: number; usdcT?: any };

function RoundBar({ round, left, label }: { round: number; left: number; label: string }) {
  return (
    <div className="roundbtn">
      <span>
        {label} {round.toLocaleString()} · {(left / 1000).toFixed(1)} s
      </span>
      <i style={{ width: `${100 - (left / ROUND_MS) * 100}%` }} />
    </div>
  );
}

/** Lenders' offers (rising) and borrowers' bids (falling) as step curves crossing at the clearing rate. */
function Curves({ rate, matched }: { rate: number; matched: number }) {
  const W = 760, H = 300, pad = 40;
  const x = (m: number) => pad + (m / 4) * (W - pad - 10);
  const y = (r: number) => H - 30 - ((r - 5) / 8) * (H - 60);
  const steps = (pts: [number, number][]) => pts.map(([m, r], i) => (i ? `H${x(m)}V${y(r)}` : `M${x(m)},${y(r)}`)).join("");
  const lend: [number, number][] = [[0, 5.5], [0.3, 5.5], [0.3, 6.1], [0.7, 6.1], [0.7, 6.9], [1.2, 6.9], [1.2, 7.6], [1.8, 7.6], [1.8, rate - 0.15], [matched, rate - 0.15], [matched, rate], [2.9, rate + 0.5], [2.9, rate + 1.2], [3.4, rate + 1.2], [3.4, rate + 2], [4, rate + 2]];
  const bid: [number, number][] = [[0, 12.4], [0.4, 12.4], [0.4, 11.3], [0.9, 11.3], [0.9, 10.4], [1.4, 10.4], [1.4, 9.4], [1.9, 9.4], [1.9, rate + 0.2], [matched, rate + 0.2], [matched, rate - 0.6], [3, rate - 0.6], [3, rate - 1.6], [3.5, rate - 1.6], [3.5, rate - 2.4], [4, rate - 2.4]];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="curves" role="img" aria-label={`Clearing rate ${rate.toFixed(2)}% with ${matched.toFixed(1)} million matched`}>
      {[6, 8, 10, 12].map((r) => (
        <g key={r}>
          <line x1={pad} x2={W - 10} y1={y(r)} y2={y(r)} stroke="#2B343B" />
          <text x={4} y={y(r) + 4} fill="#AAB4BA" fontSize="12">
            {r}%
          </text>
        </g>
      ))}
      {[0, 1, 2, 3, 4].map((m) => (
        <text key={m} x={x(m)} y={H - 8} fill="#AAB4BA" fontSize="12" textAnchor="middle">
          {m ? m + "M" : "0"}
        </text>
      ))}
      <path d={steps(bid) + `V${y(5)}H${x(0)}Z`} fill="rgba(230,211,138,.05)" />
      <path d={steps(bid)} stroke="#8FA9B8" strokeWidth="2" fill="none" />
      <path d={steps(lend)} stroke="#D3D8DA" strokeWidth="2" fill="none" />
      <line x1={pad} x2={W - 10} y1={y(rate)} y2={y(rate)} stroke="#E6D38A" strokeWidth="2" />
      <line x1={x(matched)} x2={x(matched)} y1={20} y2={H - 30} stroke="#AAB4BA" strokeDasharray="3 4" />
      <circle cx={x(matched)} cy={y(rate)} r="13" fill="rgba(230,211,138,.18)" stroke="#E6D38A" />
      <circle cx={x(matched)} cy={y(rate)} r="5" fill="#FFF7D6" />
      <text x={W - 14} y={y(rate) - 10} fill="#E6D38A" fontSize="13" textAnchor="end">
        {rate.toFixed(2)}%
      </text>
      <text x={x(matched) + 8} y={H - 38} fill="#D3D8DA" fontSize="13">
        {matched.toFixed(1)}M USDC matched
      </text>
    </svg>
  );
}

function LendView({ s, setS, now, round, rate, left, usdcT }: ViewProps) {
  const [amt, setAmt] = useState("10000");
  const [floor, setFloor] = useState(0);
  const a = Number(amt.replace(/,/g, "")) || 0;
  const pending = s.pending?.kind === "lend" ? s.pending : undefined;
  const latest = s.lends[s.lends.length - 1];
  const justMatched = latest && now - latest.at < 8000;
  const earned = s.lends.reduce((t, l) => t + accrued(l.amount, l.rate, l.at, now), 0);
  const can = a > 0 && a <= s.usdc && !s.pending;

  const lend = () =>
    setS((st) => ({ ...st, usdc: st.usdc - a, pending: { kind: "lend", amount: a, minRate: floor || undefined, round }, log: [...st.log, { t: `Lend order ${money(a)} USDC`, s: `Joined round ${round.toLocaleString()}` }] }));
  const withdraw = (l: Lend) =>
    setS((st) => {
      const i = accrued(l.amount, l.rate, l.at, Date.now());
      return { ...st, usdc: st.usdc + l.amount + i, lends: st.lends.filter((x) => x.id !== l.id), log: [...st.log, { t: `Withdrew ${money(l.amount)} USDC`, s: `Plus ${i.toFixed(6)} USDC interest` }] };
    });
  const cancel = () => setS((st) => ({ ...st, usdc: st.usdc + (st.pending?.amount || 0), pending: undefined }));

  return (
    <>
      <div className="grid credit">
        <section className="card">
          <h2>
            <span>
              USDC lending <small className="inl">Round {round.toLocaleString()}</small>
            </span>
            <small>
              <span className="lg l1" /> Lenders' offers <span className="lg l2" /> Borrowers' bids
            </small>
          </h2>
          <div className="rate">
            <span className="big">{rate.toFixed(2)}%</span>
            <span>
              Clearing rate
              <small>Lenders earn it. Borrowers pay it.</small>
            </span>
          </div>
          <Curves rate={rate} matched={matchedFor(round)} />
        </section>
        <section className="card">
          {justMatched && !pending ? (
            <div className="done">
              <div className="tick">✓</div>
              <div className="muted">You are lending</div>
              <div className="big sm2">
                {money(latest.amount)} <small>USDC</small>
              </div>
              <p>
                at <b className="g">{latest.rate.toFixed(2)}%</b>, matched with {latest.borrowers} borrowers
              </p>
              <hr />
              <div className="muted">Interest earned</div>
              <div className="big sm3">{accrued(latest.amount, latest.rate, latest.at, now).toFixed(6)} <small>USDC</small></div>
              <div className="kv">
                <span>Round</span>
                <b>{latest.round.toLocaleString()}</b>
              </div>
            </div>
          ) : (
            <>
              <h2>
                Lend <small>USDC</small>
              </h2>
              <div className="field">
                <div className="top">
                  <span>You lend</span>
                  <span>
                    Balance {money(s.usdc)}
                    <button className="link" onClick={() => setAmt(String(Math.floor(s.usdc)))}>
                      Max
                    </button>
                  </span>
                </div>
                <div className="row">
                  <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} disabled={!!pending} aria-label="Amount to lend" />
                  <span className="tokbtn static">
                    <Logo t={usdcT} />
                    USDC
                  </span>
                </div>
              </div>
              <div className="opts single">
                <label>
                  Lowest rate you accept
                  <select value={floor} onChange={(e) => setFloor(Number(e.target.value))} disabled={!!pending}>
                    <option value={0}>Any rate</option>
                    {[7, 7.5, 8, 8.5, 9, 9.5].map((r) => (
                      <option key={r} value={r}>
                        {r.toFixed(1)}% or more
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="kv">
                <span>Rate this round</span>
                <b className="g">{rate.toFixed(2)}%</b>
              </div>
              <div className="kv">
                <span>Interest per year</span>
                <b>{money((a * rate) / 100)} USDC</b>
              </div>
              <div className="kv last">
                <span>Matched with</span>
                <b>Borrowers in the round</b>
              </div>
              {pending ? (
                <>
                  <RoundBar round={round} left={left} label={pending.minRate && rate < pending.minRate ? `Waiting for ${pending.minRate}%, round` : "In round"} />
                  <button className="link center" onClick={cancel}>
                    Cancel order
                  </button>
                </>
              ) : (
                <button className="btn" disabled={!can} onClick={lend}>
                  {a > s.usdc ? "Not enough paper USDC" : floor && rate < floor ? `Lend at ${floor}% or more` : `Lend at ${rate.toFixed(2)}%`}
                </button>
              )}
            </>
          )}
        </section>
      </div>
      <section className="card mt">
        <h2>
          Your lending <small>{s.lends.length ? `${earned.toFixed(6)} USDC earned so far` : ""}</small>
        </h2>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Asset</th>
                <th className="n">Lent</th>
                <th className="n">Rate</th>
                <th>Matched with</th>
                <th className="n">Interest earned</th>
                <th className="n" />
              </tr>
            </thead>
            <tbody>
              {s.lends.map((l) => (
                <tr key={l.id}>
                  <td>
                    <Logo t={usdcT} /> USDC
                  </td>
                  <td className="n">{money(l.amount)}</td>
                  <td className="n">{l.rate.toFixed(2)}%</td>
                  <td>{l.borrowers} borrowers</td>
                  <td className="n">{accrued(l.amount, l.rate, l.at, now).toFixed(6)}</td>
                  <td className="n">
                    <button className="sm" onClick={() => withdraw(l)}>
                      Withdraw
                    </button>
                  </td>
                </tr>
              ))}
              {!s.lends.length && (
                <tr>
                  <td colSpan={6} className="empty">
                    Nothing lent yet. Enter an amount and join the next round.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function BorrowView({ s, setS, now, round, rate, left, px, hypeT, usdcT }: ViewProps & { px: number; hypeT?: any }) {
  const [coll, setColl] = useState("200");
  const c = Math.min(Number(coll.replace(/,/g, "")) || 0, s.hype);
  const limit = c * px * LTV;
  const [pct, setPct] = useState(50);
  const amount = Math.floor((limit * pct) / 100);
  const pending = s.pending?.kind === "borrow" ? s.pending : undefined;
  const latest = s.loans[s.loans.length - 1];
  const justDone = latest && now - latest.at < 6000;
  const can = c > 0 && amount > 0 && !s.pending;
  const depth = useMemo(() => {
    const base = 2.4;
    return [2, 1.6, 1.2, 0.8, 0.4].map((d, i) => ({ d, ask: px * (1 + d / 100), bid: px * (1 - d / 100), a: base * (1 - i * 0.2) + 0.03 * Math.sin(round / 3 + i), b: base * (1 - i * 0.19) + 0.03 * Math.cos(round / 4 + i) }));
  }, [px, Math.floor(round / 2)]);
  const maxD = Math.max(...depth.map((x) => Math.max(x.a, x.b)));
  const total = depth[0].a + depth[0].b;

  const borrow = () =>
    setS((st) => ({ ...st, hype: st.hype - c, pending: { kind: "borrow", amount, collateral: c, round }, log: [...st.log, { t: `Borrow order ${money(amount, 0)} USDC`, s: `Locked ${num(c, 2)} HYPE · round ${round.toLocaleString()}` }] }));
  const repay = (l: Loan) =>
    setS((st) => {
      const owed = l.amount + accrued(l.amount, l.rate, l.at, Date.now());
      if (st.usdc < owed) return st;
      return { ...st, usdc: st.usdc - owed, hype: st.hype + l.collateral, loans: st.loans.filter((x) => x.id !== l.id), log: [...st.log, { t: `Repaid ${money(owed)} USDC`, s: `${num(l.collateral, 2)} HYPE collateral returned` }] };
    });

  return (
    <div className="grid">
      <div>
        <section className="card">
          <h2>
            Borrow <small>USDC</small>
          </h2>
          <div className="field">
            <div className="top">
              <span>Collateral</span>
              <span>≈ {money(c * px)} USDC</span>
            </div>
            <div className="row">
              <input inputMode="decimal" value={coll} onChange={(e) => setColl(e.target.value)} disabled={!!pending} aria-label="HYPE collateral" />
              <span className="tokbtn static">
                <Logo t={hypeT} />
                HYPE
              </span>
            </div>
            <div className="sub">Paper balance {num(s.hype, 2)} HYPE</div>
          </div>
          <div className="field mt8">
            <div className="top">
              <span>You borrow</span>
              <span>Limit {money(limit, 0)} USDC</span>
            </div>
            <div className="row">
              <input readOnly value={amount.toLocaleString("en-US")} aria-label="USDC to borrow" />
              <span className="tokbtn static">
                <Logo t={usdcT} />
                USDC
              </span>
            </div>
            <input className="slider" type="range" min={0} max={100} value={pct} onChange={(e) => setPct(Number(e.target.value))} disabled={!!pending} aria-label="Share of limit" />
          </div>
          <div className="kv">
            <span>Rate</span>
            <b className="g">{rate.toFixed(2)}%</b>
          </div>
          <div className="kv">
            <span>Limit used</span>
            <b>{pct}%</b>
          </div>
          <div className="kv last">
            <span>Liquidation price</span>
            <b>{c && amount ? `${num(amount / (c * LIQ), 3)} USDC per HYPE` : "–"}</b>
          </div>
          {pending ? (
            <RoundBar round={round} left={left} label="In round" />
          ) : justDone ? (
            <div className="roundbtn done2">Borrowed in round {latest.round.toLocaleString()}</div>
          ) : (
            <button className="btn" disabled={!can} onClick={borrow}>
              Borrow {amount ? money(amount, 0) + " " : ""}USDC
            </button>
          )}
        </section>
        <section className="card mt">
          <h2>Your loans</h2>
          <table>
            <thead>
              <tr>
                <th>Borrowed</th>
                <th>Collateral</th>
                <th className="n">Rate</th>
                <th className="n">Health</th>
                <th className="n" />
              </tr>
            </thead>
            <tbody>
              {s.loans.map((l) => {
                const owed = l.amount + accrued(l.amount, l.rate, l.at, now);
                const health = (l.collateral * px * LIQ) / owed;
                return (
                  <tr key={l.id}>
                    <td>{money(l.amount, 0)} USDC</td>
                    <td>{num(l.collateral, 2)} HYPE</td>
                    <td className="n">{l.rate.toFixed(2)}%</td>
                    <td className={"n " + (health < 1.15 ? "warnc" : "okc")}>{health.toFixed(2)}</td>
                    <td className="n">
                      <button className="sm" disabled={s.usdc < owed} onClick={() => repay(l)}>
                        Repay
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!s.loans.length && (
                <tr>
                  <td colSpan={5} className="empty">
                    No loans yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      </div>
      <section className="card">
        <h2>
          <span>
            Book depth <small className="inl">HYPE / USDC</small>
          </span>
          <small>
            <span className="lg l1" /> Asks <span className="lg l2" /> Bids
          </small>
        </h2>
        <div className="stats3">
          <div>
            Depth within 2% of the market
            <b>
              {total.toFixed(2)}M <small>USDC</small>
            </b>
          </div>
          <div>
            Loan-to-value limit
            <b>{Math.round(LTV * 100)}%</b>
          </div>
          <div>
            You can borrow up to
            <b className="g">
              {money(limit, 0)} <small>USDC</small>
            </b>
          </div>
        </div>
        <table className="depth">
          <thead>
            <tr>
              <th>Distance</th>
              <th className="n">Price</th>
              <th className="n">Depth to here</th>
              <th className="w" />
            </tr>
          </thead>
          <tbody>
            {depth.map((x) => (
              <tr key={"a" + x.d}>
                <td>+{x.d.toFixed(1)}%</td>
                <td className="n">{num(x.ask, 3)}</td>
                <td className="n">{x.a.toFixed(2)}M</td>
                <td>
                  <i className="bar" style={{ width: `${(x.a / maxD) * 100}%` }} />
                </td>
              </tr>
            ))}
            <tr className="midrow">
              <td colSpan={4}>
                <span className="g serif">{num(px, 3)}</span> <span className="muted">Market price</span>
              </td>
            </tr>
            {[...depth].reverse().map((x) => (
              <tr key={"b" + x.d}>
                <td>−{x.d.toFixed(1)}%</td>
                <td className="n">{num(x.bid, 3)}</td>
                <td className="n">{x.b.toFixed(2)}M</td>
                <td>
                  <i className="bar b" style={{ width: `${(x.b / maxD) * 100}%` }} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="hint">Price is the live HYPE market price. Depth is simulated for the paper market.</p>
      </section>
    </div>
  );
}

/** Paper positions for the Portfolio page. */
export function PaperSummary() {
  const [s] = usePaper();
  const now = useNow(1000);
  if (!s.lends.length && !s.loans.length) return null;
  const lent = s.lends.reduce((t, l) => t + l.amount, 0);
  const earned = s.lends.reduce((t, l) => t + accrued(l.amount, l.rate, l.at, now), 0);
  const debt = s.loans.reduce((t, l) => t + l.amount + accrued(l.amount, l.rate, l.at, now), 0);
  const coll = s.loans.reduce((t, l) => t + l.collateral, 0);
  return (
    <section className="card mt">
      <h2>
        Paper positions <small>Lend and Borrow preview</small>
      </h2>
      <div className="kv">
        <span>Lending</span>
        <b>
          {money(lent)} USDC · earned {earned.toFixed(6)}
        </b>
      </div>
      <div className="kv">
        <span>Borrowing</span>
        <b>
          {money(debt)} USDC against {num(coll, 2)} HYPE
        </b>
      </div>
      {s.log
        .slice(-4)
        .reverse()
        .map((l, i) => (
          <div className="act" key={i}>
            <i>·</i>
            <div>
              {l.t}
              <small>{l.s}</small>
            </div>
          </div>
        ))}
    </section>
  );
}
