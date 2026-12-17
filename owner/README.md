# The owner's page

`equator-owner.html` is the page the owner's wallet uses to accept ownership of a new deployment and to pause the
contracts earlier deployments left behind. It is a static file, used from your own computer:

- `node owner/serve.mjs` and open http://127.0.0.1:8547/ in the browser that has the owner wallet (it serves only
  that file, only to this computer). Use this with MetaMask and most extension wallets: they do not run on `file://`
  pages unless "Allow access to file URLs" is switched on in the extension's settings;
- or open the file itself (`file://…`) where your wallet allows it. It is **not** served by the keeper service: the keeper host holds
the keeper key and runs many npm packages, and whoever could change the page there could choose what the owner signs
(audit L-06). The keeper's `/own` now answers 410, and `/own.json` stays as a read-only list.

What the page can do is fixed in the file:

- it sends exactly two calls, `acceptOwnership()` (`0x79ba5097`) and `pause()` (`0x8456cb59`), and only to the
  addresses built into it from `contracts/deployments/production.json`. Any other call is refused before the wallet
  is asked;
- it refuses to send unless the wallet is on Elysium (chain 99901);
- after connecting it checks on chain that Credit and Pool read their prices from the PriceModule it lists, and
  accepts nothing if they do not;
- its script is pinned by its SHA-256 in a `Content-Security-Policy`, and it loads nothing from anywhere.

**With the owner timelock** (fix review of audit 3). When `production.json` names a `timelock`, the four contracts are the timelock's and the page lists one contract to accept: the timelock. After connecting it reads that each of the four is owned by the timelock, and accepts nothing if one is not. Under "Owner calls through the timelock" it lists the calls that take effect at once (pause and unpause of the Pool, Credit and the OTC, and for WHYPE the Pool's liquidation pause and the three price switches), each as the timelock's address and the data of `instant(target, data)` for the Safe's Transaction Builder. The page sends none of them. Calls that wait 24 hours (`schedule`, `execute`, `cancel`) are written by `contracts/scripts/owner-batch.js`, which reads the chain first, and `PRESET=pause-all` there writes one file that pauses all three.

**When the owner is a Safe** (it is since 9 December 2026: `0xCA19…55Ec`), the page cannot send for it. Its "Owner is a Safe" list gives each call as an address and 4-byte data, to enter in the Safe's Transaction Builder. Connect any wallet to see which of them are still needed.

In the wallet, still check that each request is `acceptOwnership()` or `pause()` (4 bytes of data) to an address
listed on the page.

## After a deploy

1. Commit the new `contracts/deployments/production.json`.
2. `node owner/build.mjs`: it rewrites `equator-owner.html` and prints its SHA-256. Commit both. (`--check` tells
   whether the committed page is up to date; `npm test` in `keeper` checks it too.)
3. Open the page from a fresh checkout of the reviewed commit, and compare `shasum -a 256 owner/equator-owner.html`
   with the hash below (update it here in the same commit).

Current page: `sha256 7d853627160315cda77d6f52f584933945a77b3dd0cd99e67875d6fa6e291700`
