# MobiPOS

A mobile point of sale that keeps selling with no network and syncs with EKBN MobiFinAcc App.
It is an installable web app made of static files, with no build step and no runtime packages to install.

## Run it
```
npm start        # http://localhost:8080, pairing code TRYMOB1P
npm test
npm run test:integration   # against the real server in ../mobifinacc, after its npm install
```
`npm start` runs a **development stand-in** for the accounting app. It keeps data in memory only. Never use it for a real shop.
Open `/?demo` for the sample shop, which runs wholly in the browser.

## Deploy
Copy `public/` to any HTTPS folder, for example `/pos/` on the server that runs EKBN MobiFinAcc App.
All paths are relative, so moving to another domain needs no code change. Two things follow a domain move:
- Browser storage belongs to one domain. Sync every till before the move, then pair it again on the new address.
- Change `VERSION` in `public/sw.js` with every release, or phones keep the old version.

## How it fits together
| File | Job |
|---|---|
| `core.js` | Money, tax, refunds and the event hash chain |
| `pos.js` | The event log and the sync engine |
| `api.js` | The only file that knows the server API |
| `store.js` | IndexedDB storage |
| `app.js` | Screens |
| `standin.js`, `sample.js` | Sample shop and the simulated accounting app and gateway |

The API contract is `docs/mobipos-sync-api-v1.md` in this repository.

## Known limits
- Data on the phone is not encrypted by MobiPOS. The hash chain shows if a record was changed; it does not hide it. Use the phone's screen lock.
- MobiPeya payments are simulated until the gateway is live.
- Receipts are not MRA fiscal receipts. Malawi's Electronic Invoicing System is not connected yet.
- Camera scanning needs a browser with `BarcodeDetector`, such as Chrome on Android. Bluetooth and USB scanners work everywhere.
- PINs are kept per till, not shared between tills.

`public/vendor/qrcode.js` is qrcode-generator 2.0.4 by Kazuhiko Arase, MIT licence. Fonts are under the SIL Open Font License, in `public/fonts/`.
