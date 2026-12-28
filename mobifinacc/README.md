# EKBN MobiFinAcc App

Finance and accounting on a phone. It records sales, bills, receipts, payments and stock, reads scanned forms, collects through MobiPeya, matches statements, warns and forecasts, works offline, and syncs with MobiPOS tills.

## Try it

Needs [Node.js](https://nodejs.org) 22.13 or later.

```sh
cd mobifinacc
npm install
npm start
```

Open http://localhost:8080. The setup code is printed in the terminal. You create the owner, add the account to an authenticator app, and then set up the business or look around the sample shop.

A phone needs HTTPS to install the app and work offline, so for real use put it behind a domain (below). On the same Wi-Fi you can still open `http://<computer's address>:8080` to look.

## What needs setting up

Copy `.env.example` to `.env`. Each line explains itself.

| For | Set |
| --- | --- |
| Reading scanned forms, and the adviser | `ANTHROPIC_API_KEY`. The default model, `claude-opus-5-6`, needs an account with 30-day data retention. Photos are sent to Anthropic to be read. |
| Backup to computer and email | `BACKUP_PASSPHRASE` with `BACKUP_DIR`, `BACKUP_EMAIL` and `SMTP_URL` |
| Collecting through MobiPeya | `MOBIPEYA_API_URL`, `MOBIPEYA_MERCHANT_ID`, `MOBIPEYA_MERCHANT_PIN` |
| Sending money through MobiPeya | also `MOBIPEYA_PAYOUT_PHONE`, `MOBIPEYA_PAYOUT_PIN` |

Without these the rest still works: forms can be typed in beside the photo, and payments use a built-in test gateway.

## Putting it on www.dividendgroup.mw

It needs a server that can run Node.js or Docker. Hosting for plain web pages, such as GitHub Pages, can only show the on-this-phone version, with no sign-in, sync, payments or form reading.

```sh
docker build -t mobifinacc .          # in the repository's top folder
docker run -d --restart unless-stopped -p 127.0.0.1:8080:8080 -v mobifinacc:/data --env-file mobifinacc/.env mobifinacc
docker logs <container>               # shows the setup code
```

Set `PUBLIC_URL=https://www.dividendgroup.mw` and `TRUST_PROXY=1`, and put an HTTPS proxy in front. With [Caddy](https://caddyserver.com) that is the whole configuration:

```
www.dividendgroup.mw {
  reverse_proxy 127.0.0.1:8080
}
```

Back up the `data.key` file in the data folder, or set `DATA_KEY` yourself. The books cannot be opened without it. A backup file does not need it, only its passphrase.

To rebuild from a backup into an empty data folder: `BACKUP_PASSPHRASE=... npm run restore -- backup.mfb`.

## How the books are kept safe

- **Tamper evidence.** Every entry carries a SHA-256 fingerprint of the one before it, as in a blockchain. Changing an old entry breaks every fingerprint after it, and the app shows where. The latest fingerprint goes out with each backup email, so a rewritten history can be proved. It is one business's private chain: no public network, coins or mining.
- **Encryption.** The chain does not hide anything, so the books are also encrypted with AES-256-GCM on the server, on each phone, and in backup files.
- **Sign-in.** Password and a 6-digit authenticator code, with one-time recovery codes. Sending money, pairing a till and saving a backup ask for a fresh code.
- **People.** Owners do everything. Accountants record but cannot send money. Viewers look. Everyone signed in holds the full books, so give cashiers a MobiPOS till.

## Limits to know about

- MobiPeya is itself a prototype that moves no real money. It shows a payment code or link; it cannot push a prompt to a customer's phone, and it has no bank transfers. Bank payments go out as a transfer (EFT) file for you to upload at your bank, whose column order may need adjusting.
- Forecasts are arithmetic on your own history, not AI. They need two weeks of entries to be more than rough. AI reads forms and answers questions; it never records anything itself.
- Fiscal invoices for the Malawi Revenue Authority's electronic invoicing system are not built.

## Code

`public/core/` holds the accounting: pure functions with no dependencies, run identically on the phone and the server. `server/` adds sign-in, storage, payments, AI, backup and the [MobiPOS API](../docs/mobipos-sync-api-v1.md). `public/` is the app, with no build step.

```sh
npm test                                  # accounting, server and phone-size browser tests
PEYA_URL=http://localhost:8080 npm test   # also against a running MobiPeya API
```

The browser tests use an installed Chrome, or the one named in `CHROME`.
