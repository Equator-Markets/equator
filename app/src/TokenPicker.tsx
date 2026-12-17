import { useEffect, useState } from "react";
import { isAddress, type PublicClient } from "viem";
import { lookupToken, saveToken, searchTokens, type Token } from "./tokens";
import { CopyAddr, Logo, Modal, short, usd } from "./ui";

export function TokenPicker(props: {
  open: boolean;
  onClose: () => void;
  onPick: (t: Token) => void;
  tokens: Token[];
  client?: PublicClient;
  onAdd: (t: Token) => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const [found, setFound] = useState<Token[]>([]);
  const [pending, setPending] = useState<{ t: Token; reason?: string }>();

  useEffect(() => {
    if (!props.open) {
      setQ("");
      setFound([]);
      setMsg(undefined);
      setPending(undefined);
    }
  }, [props.open]);

  useEffect(() => {
    setMsg(undefined);
    setPending(undefined);
    const s = q.trim();
    if (!s) return setFound([]);
    const id = setTimeout(async () => {
      setBusy(true);
      try {
        if (isAddress(s)) {
          if (!props.client) throw new Error("Connecting to Elysium…");
          const r = await lookupToken(props.client, s);
          if (r.tradable) setFound([r.token]);
          else {
            setFound([]);
            setPending({ t: r.token, reason: r.reason });
          }
        } else if (s.length >= 2) {
          setFound(await searchTokens(s));
        }
      } catch (e: any) {
        setFound([]);
        setMsg(e?.message || "Lookup failed");
      } finally {
        setBusy(false);
      }
    }, 350);
    return () => clearTimeout(id);
  }, [q, props.client]);

  const local = props.tokens.filter(
    (t) => !q || t.symbol.toLowerCase().includes(q.toLowerCase()) || t.name.toLowerCase().includes(q.toLowerCase()) || t.address.toLowerCase() === q.trim().toLowerCase()
  );
  const seen = new Set(local.map((t) => t.address.toLowerCase()));
  const rows = [...local, ...found.filter((t) => !seen.has(t.address.toLowerCase()))];

  const pick = (t: Token) => {
    saveToken(t);
    props.onAdd(t);
    props.onPick(t);
    props.onClose();
  };

  return (
    <Modal open={props.open} onClose={props.onClose}>
      <h3>Select a token</h3>
      <input
        className="search"
        autoFocus
        placeholder="Search name or paste a contract address"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        spellCheck={false}
      />
      <p className="hint">Any Elysium token with a Uniswap or Montra pool can trade here. Paste its contract to add it.</p>
      <div className="toklist">
        {rows.map((t) => (
          <button key={t.address} className="tokrow" onClick={() => pick(t)}>
            <Logo t={t} size={32} />
            <span className="tn">
              <b>{t.symbol}</b>
              <small>
                {t.name} · {short(t.address)}
                {!/^0xe{40}$/i.test(t.address) && <CopyAddr a={t.address} />}
              </small>
            </span>
            <span className="tp">{usd(t.priceUsd)}</span>
          </button>
        ))}
        {busy && <p className="hint">Looking it up…</p>}
        {msg && <p className="warn">{msg}</p>}
        {pending && (
          <div className="warnbox">
            <div className="tokrow static">
              <Logo t={pending.t} size={32} />
              <span className="tn">
                <b>{pending.t.symbol}</b>
                <small>
                  {pending.t.name} · {short(pending.t.address)} <CopyAddr a={pending.t.address} />
                </small>
              </span>
            </div>
            <p>{pending.reason} Equator only lists tokens that trade on a live pool.</p>
          </div>
        )}
        {!busy && !rows.length && !pending && !msg && q.trim().length >= 2 && <p className="hint">Nothing found. Try the contract address.</p>}
      </div>
    </Modal>
  );
}
