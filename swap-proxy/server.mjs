// Tiny proxy for the 0x Swap API. Keeps the API key server-side and pins Equator's fee,
// so the browser never sees the key and a client cannot strip the fee.
import http from "node:http";

const KEY = process.env.ZEROX_API_KEY;
const FEE_RECIPIENT = process.env.FEE_RECIPIENT || "0x14cac467e259218aDFcf30b69a98d1CB3d89B035";
const FEE_BPS = process.env.FEE_BPS || "10";
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://equator-app.onrender.com").split(",");
const PORT = process.env.PORT || 10000;
// GeckoTerminal rate-limits per IP. One cached server-side copy serves every visitor.
// With a CoinGecko key (CG_API_KEY, CG_PLAN=demo|pro) the same data comes from CoinGecko's onchain API,
// which rate-limits per key instead of per (shared) server IP.
const CG_KEY = process.env.CG_API_KEY;
const CG_PRO = process.env.CG_PLAN === "pro";
const GT_BASE = CG_KEY ? (CG_PRO ? "https://pro-api.coingecko.com/api/v3/onchain/" : "https://api.coingecko.com/api/v3/onchain/") : "https://api.geckoterminal.com/api/v2/";
const GT_HEADERS = { accept: "application/json", ...(CG_KEY ? { [CG_PRO ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: CG_KEY } : {}) };
const GT_OK = /^(networks\/elysium\/[a-z0-9_\/,]+|search\/pools)$/i;
const gtCache = new Map(); // key -> { at, status, body }
async function geckoterminal(path, search) {
  if (!GT_OK.test(path)) return { status: 404, body: '{"message":"not allowed"}' };
  const key = path + "?" + search;
  const ttl = path.startsWith("search") ? 300_000 : 60_000;
  const hit = gtCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit;
  try {
    const r = await fetch(GT_BASE + key, { headers: GT_HEADERS });
    const body = await r.text();
    if (r.ok) {
      const v = { at: Date.now(), status: 200, body };
      gtCache.set(key, v);
      if (gtCache.size > 500) gtCache.delete(gtCache.keys().next().value);
      return v;
    }
    if (hit) return hit; // rate-limited: serve the last good copy
    return { status: r.status, body };
  } catch {
    return hit || { status: 502, body: '{"message":"Upstream error"}' };
  }
}

const ALLOWED = new Set(["chainId", "sellToken", "buyToken", "sellAmount", "taker", "slippageBps"]);

http
  .createServer(async (req, res) => {
    const origin = req.headers.origin || "";
    const cors = ORIGINS.includes(origin) || origin.startsWith("http://localhost:") ? origin : ORIGINS[0];
    res.setHeader("access-control-allow-origin", cors);
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") return res.writeHead(204, { "access-control-allow-methods": "GET" }).end();
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/healthz") return res.writeHead(200).end("ok");
    if (req.method === "GET" && url.pathname.startsWith("/gt/")) {
      const g = await geckoterminal(url.pathname.slice(4), url.searchParams.toString());
      return res.writeHead(g.status, { "content-type": "application/json", "cache-control": "public, max-age=30" }).end(g.body);
    }
    const kind = url.pathname.replace(/^\//, "");
    if (req.method !== "GET" || !["price", "quote"].includes(kind)) return res.writeHead(404).end();

    const q = new URLSearchParams();
    for (const [k, v] of url.searchParams) if (ALLOWED.has(k)) q.set(k, v);
    if (q.get("chainId") !== "99901") return res.writeHead(400, { "content-type": "application/json" }).end('{"message":"Elysium only"}');
    const buy = q.get("buyToken");
    q.set("swapFeeRecipient", FEE_RECIPIENT);
    q.set("swapFeeBps", FEE_BPS);
    if (buy) q.set("swapFeeToken", buy);

    try {
      const r = await fetch(`https://api.0x.org/swap/allowance-holder/${kind}?${q}`, {
        headers: { "0x-api-key": KEY, "0x-version": "v2" },
      });
      const body = await r.text();
      res.writeHead(r.status, { "content-type": "application/json", "cache-control": "no-store" }).end(body);
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ message: "Upstream error" }));
    }
  })
  .listen(PORT, () => console.log("swap proxy on", PORT));
