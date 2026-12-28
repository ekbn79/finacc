# MRA invoicing API for client businesses, v1

Lets a VAT-registered business report sales from its own system to the Malawi Revenue Authority's Electronic Invoicing
System (EIS) through a MobiFinAcc server. The business connects **its own** MRA account. Its details, keys and invoices are
kept apart from every other business on the server.

## Before you start
1. The server's owner adds your business under More, "MRA electronic invoicing", and gives you an API key.
2. You register on the [MRA EIS portal](https://eis-portal.mra.mw/), have your products approved, and apply for a terminal. MRA
   sends you a terminal activation code.
3. You send that code to `POST /terminals` once.

Your key works in one mode: `simulated` (practice, any activation code), `sandbox` or `live`.

## Rules
- Base path `/api/eis/v1`, JSON over HTTPS, `Authorization: Bearer eis_…`. Keep the key on your server, never in a web page or phone app.
- Money is a whole number of tambala (`11750` = MWK 117.50). Quantities are in thousandths (`1500` = 1.5). Tax rates are in
  basis points (`1750` = 17.5%). Prices include VAT.
- Errors: an HTTP status and `{"error":{"code":"…","message":"…"}}`. 600 calls a minute per business.

## Terminals
`POST /terminals` `{"activation_code":"…","name":"Shop 1"}`
→ `{"id":"…","name":"Shop 1","status":"active","message":null,"tin":"…","trading_name":"…","site":"…"}`

| `status` | What to do |
|---|---|
| `active` | Nothing |
| `confirming` | Nothing. The server keeps trying to confirm with MRA |
| `needs_numbers` | `POST /terminals/numbers` `{"terminal_id":"…","taxpayer_id":1000,"position":1}` with the numbers from MRA |
| `blocked` | MRA stopped it. `message` says why. The server asks MRA every few minutes whether it may continue |
| `reconnect` | Remove it and connect with a new code |

`POST /terminals/remove` `{"terminal_id":"…"}`. `GET /status` lists terminals and counts invoices.

## Invoices
`POST /invoices`
```json
{"id":"INV-1001","issued_at":"2026-12-28T08:15:00Z","payment_method":"Cash",
 "buyer":{"tin":null,"name":null,"authorization_code":null},
 "lines":[{"product_code":"6001","description":"Sugar 1 kg","qty":2000,"unit_price":11750,"discount":0,"tax_bp":1750}],
 "total":23500}
```
- `id` is yours. Sending the same invoice again is safe and returns the first result. A different invoice under a used `id` gets 409 `id_reused`.
- `product_code` must be approved for your site in the MRA portal.
- Optional: `terminal_id` (otherwise your first terminal), `amount_tendered`, and on a line `tax_rate_id`, `is_product`, `total`, `tax`.
- Line total = round(qty × unit_price / 1000) − discount. Tax = round(total × bp / (10000 + bp)).

The answer is `pending` at first. Ask with `GET /invoices?ids=INV-1001,INV-1002` (up to 50):
```json
{"results":[{"id":"INV-1001","status":"issued","invoice_number":"H1-B-JY7b-B","verify_url":"https://…","issued_at":"…","message":null,"mode":"live"}]}
```
Print the number, and `verify_url` as a QR code. `verify_url` is null when the answer was lost after MRA took the invoice. Only `mode: "live"` is a fiscal receipt.

- `failed`: MRA refused it, and `message` says why. After correcting the product or rate in the MRA portal, `POST /invoices/retry` `{"id":"…"}`. If the invoice itself was wrong, send a corrected one under a new `id`.
- `GET /invoices?status=pending|issued|failed|manual` lists the latest 100.

## Returns
MRA's published API has no call for returns or cancelled receipts. They are made in the MRA portal, where MRA approves them.
`POST /returns` `{"id":"RET-7","invoice_id":"INV-1001","reason":"Damaged"}` keeps it on your list as `manual`, and
`POST /returns/done` `{"id":"RET-7"}` ticks it off. Nothing is sent to MRA by either call.
