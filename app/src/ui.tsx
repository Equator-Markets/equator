import React, { useEffect, useState, type ReactNode } from "react";
import { formatUnits, parseUnits, type Address } from "viem";
import { imitates, isListed, type Token } from "./tokens";

export function Logo({ t, size = 22 }: { t?: Token; size?: number }) {
  const [bad, setBad] = useState(false);
  useEffect(() => setBad(false), [t?.logo]);
  if (t?.logo && !bad)
    return <img className="logo-img" src={t.logo} width={size} height={size} alt="" onError={() => setBad(true)} />;
  const sym = (t?.symbol || "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  let h = 0;
  for (const c of t?.address || "") h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="logo-mono" style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${h} 28% 42%)` }}>
      {sym}
    </span>
  );
}

export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");

export function fmt(v: bigint | undefined, d: number, max = 4) {
  if (v === undefined) return "0";
  const n = Number(formatUnits(v, d));
  return n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : n >= 1 ? max : 8 });
}
export const num = (n: number | undefined, max = 4) =>
  n === undefined || !isFinite(n) ? "–" : n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : n >= 1 ? max : 8 });
export const usd = (n?: number) => (n === undefined || !isFinite(n) ? "" : "$" + n.toLocaleString("en-US", { maximumFractionDigits: n >= 1 ? 2 : 6 }));
export const pct = (p?: number) => (p === undefined || !isFinite(p) ? "–" : (p >= 0 ? "+" : "") + p.toFixed(2) + "%");

export function parse(v: string, d: number): bigint {
  try {
    const s = v.replace(/,/g, "").trim();
    if (!s || !/^\d*\.?\d*$/.test(s)) return 0n;
    return parseUnits(s, d);
  } catch {
    return 0n;
  }
}

export function Modal({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="modal" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg" role="dialog" aria-modal="true">
        {children}
      </div>
    </div>
  );
}

export function TokenButton({ t, onClick, empty = "Select" }: { t?: Token; onClick: () => void; empty?: string }) {
  return (
    <button className="tokbtn" onClick={onClick} type="button">
      {t && <Logo t={t} />}
      <span>{t ? t.symbol : empty}</span>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2 4l4 4 4-4" stroke="currentColor" fill="none" strokeWidth="1.6" />
      </svg>
    </button>
  );
}

export const explorerTx = (h: string) => `https://elysium.kinetiq.xyz/transaction/${h}`;
export const explorerAddr = (a: Address) => `https://elysium.kinetiq.xyz/address/${a}`;

/** Small copy-to-clipboard icon for a contract address. Safe inside a clickable row. */
export function CopyAddr({ a }: { a: string }) {
  const [done, setDone] = useState(false);
  const copy = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    e.preventDefault();
    navigator.clipboard?.writeText(a).then(() => {
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    });
  };
  return (
    <span
      role="button"
      tabIndex={0}
      className={"copy" + (done ? " done" : "")}
      title={done ? "Copied" : "Copy contract address"}
      aria-label="Copy contract address"
      onClick={copy}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && copy(e)}
    >
      {done ? (
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" stroke="currentColor" strokeWidth="1.8" fill="none" /></svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="2" stroke="currentColor" strokeWidth="1.4" fill="none" /><path d="M10.5 3.5V3a1.5 1.5 0 00-1.5-1.5H4A1.5 1.5 0 002.5 3v5A1.5 1.5 0 004 9.5h.5" stroke="currentColor" strokeWidth="1.4" fill="none" /></svg>
      )}
    </span>
  );
}

/** "Unverified" tag for a token that is not on Equator's list, red when it imitates a listed one (audit ZC-M-01). */
export function TokenMark({ t, address }: { t?: Token; address: string }) {
  if (isListed(address)) return null;
  const like = imitates({ address: address as Address, symbol: t?.symbol ?? "", name: t?.name ?? "" });
  return (
    <span className={"tag" + (like ? " warnc" : "")} title={`Not listed on Equator. Contract ${address}`}>
      {like ? `Unverified, looks like ${like}` : "Unverified"}
    </span>
  );
}

/**
 * Before a fill or a counter on an offer with an unlisted token: its full contract address, a link to the explorer,
 * and a box the user must tick. Renders nothing (and needs no tick) when both tokens are listed (audit ZC-M-01).
 */
export function UnlistedCheck({ tokens, checked, onCheck }: { tokens: { t?: Token; address: string }[]; checked: boolean; onCheck: (v: boolean) => void }) {
  const unlisted = tokens.filter((x) => !isListed(x.address));
  if (!unlisted.length) return null;
  return (
    <div className="warnbox">
      {unlisted.map(({ t, address }) => {
        const like = imitates({ address: address as Address, symbol: t?.symbol ?? "", name: t?.name ?? "" });
        return (
          <p key={address}>
            <b className={like ? "warnc" : ""}>
              {t?.symbol || "This token"} is not listed on Equator{like ? ` and is not the real ${like === "a listed token" ? "token it looks like" : like}` : ""}.
            </b>{" "}
            Anyone can make a token with any name. Check its contract before you pay:{" "}
            <a href={explorerAddr(address as Address)} target="_blank" rel="noreferrer">
              <code>{address}</code>
            </a>{" "}
            <CopyAddr a={address} />
          </p>
        );
      })}
      <label>
        <input type="checkbox" checked={checked} onChange={(e) => onCheck(e.target.checked)} /> I checked the contract address
      </label>
    </div>
  );
}

/** True when an offer's tokens need the UnlistedCheck tick. */
export const needsCheck = (...addresses: string[]) => addresses.some((a) => !isListed(a));
