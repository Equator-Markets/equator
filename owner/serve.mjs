// Serves the owner's page on this computer only (127.0.0.1), for wallets that do not run on file:// pages (MetaMask
// does not, unless "Allow access to file URLs" is switched on for the extension). Nothing but the one built file.
//   node owner/serve.mjs   then open http://127.0.0.1:8547/
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const page = path.join(path.dirname(fileURLToPath(import.meta.url)), "equator-owner.html");
const port = Number(process.env.PORT || 8547);
http
  .createServer((req, res) => {
    if ((req.url || "/").split("?")[0] !== "/") return res.writeHead(404).end();
    const html = fs.readFileSync(page, "utf8");
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? "default-src 'none'";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": `${csp}; frame-ancestors 'none'`, "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
    res.end(html);
  })
  .listen(port, "127.0.0.1", () => console.log(`owner's page: http://127.0.0.1:${port}/`));
