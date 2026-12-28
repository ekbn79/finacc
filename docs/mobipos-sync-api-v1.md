# MobiPOS ⇄ EKBN MobiFinAcc App: sync API v1

EKBN MobiFinAcc App **serves** this API and owns the books. MobiPOS is the **client**: it sells
offline, queues events, and pushes them when a mobile network is available.

## Rules
- Base path `/api/pos/v1`, JSON over HTTPS. CORS must allow the MobiPOS origin with the
  `Authorization` and `Content-Type` headers.
- Money is an integer in minor units (`12550` = 125.50) with one ISO 4217 `currency` per business.
- Quantities are integers in thousandths (`1500` = 1.5 kg; `1000` = 1 unit).
- Tax rates are integers in basis points (`1500` = 15%). Prices are tax inclusive.
- Times are RFC 3339 UTC. Event ids are UUIDs made on the device.
- Errors: HTTP status plus `{"error":{"code":"snake_case","message":"…"}}`.

## POST /pair  (no auth)
A one-time 8-character code, created by a signed-in owner in MobiFinAcc after 2FA, valid 10 minutes.
Rate-limit this endpoint.

Request `{"code":"K7QM2XPA","device_name":"Till 1"}`
Response 200:
`{"device_id":"…","token":"…","business":{"id":"…","name":"…","currency":"ZAR","tax_id":"…"}}`
Errors: 400 `invalid_code` (wrong, used or expired), 429 `rate_limited`.
Every other call sends `Authorization: Bearer <token>`. A revoked device gets 401 `device_revoked`.
The server stores only a hash of the token.

## GET /catalog?since=<cursor>
Omit `since` for everything. Returns changes after the cursor.
```json
{"cursor":"42","full":false,
 "products":[{"id":"…","sku":"…","barcode":"…","name":"…","category":"…","unit":"each",
              "price":12550,"cost":8000,"tax_bp":1500,"stock":24000,"track_stock":true,"active":true}],
 "customers":[{"id":"…","name":"…","phone":"…","balance":0,"credit_limit":500000,"active":true}]}
```
Server `stock` counts only events the server has accepted. MobiPOS subtracts its own unsent sales.

## POST /events
Up to 100 events, in `seq` order.
```json
{"events":[{"id":"uuid","device_id":"…","seq":17,"type":"sale.completed",
            "occurred_at":"2026-12-28T08:15:00Z","payload":{},"prev_hash":"hex64","hash":"hex64"}]}
```
Response 200, one result per event, same order:
`{"results":[{"id":"uuid","status":"accepted|duplicate|rejected","code":null,"message":null}],"last_seq":17}`

- **Idempotent on `id`.** A resent event returns `duplicate` and posts nothing. If the first attempt was
  rejected, the resend returns `rejected` again with the same code, because the first reply may be lost.
- When a revoked device is paired again it gets a new `device_id`, and MobiPOS re-issues its unsent
  events under it with the same `id`s and a new chain from seq 1. If such an `id` is already known,
  return `duplicate` and still advance the new device's `seq` and hash.
- `seq` starts at 1 per device with no gaps. A gap returns 409 `sequence_gap` with `last_seq`;
  MobiPOS resends from `last_seq + 1`.
- `hash` = SHA-256 hex of the canonical JSON of the event without `hash`. Canonical JSON means keys
  sorted at every level, no whitespace, UTF-8, integers only. `prev_hash` is the previous event's
  hash (64 zeros for seq 1). A mismatch returns 409 `chain_broken`. This is the tamper-evident
  ledger; it detects changes and is not encryption.
- `rejected` still uses up its `seq` and hash, so one bad event does not block the queue. The server
  keeps it for a person to review.
- One database transaction per event: journal lines, stock and the event row commit together.

### Payloads
`sale.completed`
```json
{"sale_no":"T1-000017","cashier":"Thandi","customer_id":null,
 "lines":[{"product_id":"…","name":"…","qty":2000,"unit_price":12550,"discount":0,
           "tax_bp":1500,"tax":3274,"total":25100}],
 "subtotal":21826,"tax":3274,"total":25100,
 "payments":[{"method":"cash|mobile_money|eft|card|account","amount":25100,"reference":null,
              "status":"confirmed|unverified"}]}
```
Line `total` = round(qty × unit_price / 1000) − discount. Line `tax` = round(total × bp / (10000 + bp)),
half up. `subtotal` = total − tax. Payment amounts add up to `total` (change is already deducted).
`account` needs `customer_id`. `unverified` means that the cashier typed a reference and nobody has
matched it yet, so MobiFinAcc reconciles it.

`sale.refunded` `{"refund_no":"…","sale_event_id":"…","cashier":"…","reason":"…","restock":true,"lines":[…],"subtotal":0,"tax":0,"total":0,"payments":[…]}` (positive amounts)
`shift.opened` `{"shift_id":"uuid","cashier":"…","float":50000}`
`cash.moved` `{"shift_id":"uuid","direction":"in|out","amount":10000,"reason":"…","cashier":"…"}`
`shift.closed` `{"shift_id":"uuid","cashier":"…","expected":0,"counted":0,"difference":0}`

### Suggested posting
| Event | Debit | Credit |
|---|---|---|
| Sale | Cash / Mobile money clearing / EFT clearing / Card clearing / Receivables | Sales (subtotal), VAT output (tax) |
| Sale, tracked stock | Cost of sales | Inventory |
| Refund | Sales, VAT output | The payment account; reverse cost of sales if `restock` |
| Shift difference, short | Cash over/short | Cash |

## GET /fiscal?ids=<up to 50 event ids, comma separated>
MRA receipt numbers. The business object (from `/pair` and `/catalog`) carries `"fiscal": "live"|"simulated"|null` and
`"address"` (a list of lines). `simulated` covers both the practice mode and MRA's sandbox.
```json
{"results":[{"id":"uuid","status":"issued","invoice_number":"H1-B-JY7b-B","verify_url":"https://…","issued_at":"…","message":null,"mode":"live"}]}
```
| `status` | Meaning | Ask again? |
|---|---|---|
| `pending` | Not reported yet | Yes, after each sync and every few seconds |
| `issued` | Numbered by MRA. `verify_url` may be null: print the number without a QR code | No |
| `failed` | MRA refused it. An owner can correct it and send it again in MobiFinAcc | No |
| `manual` | A return. MRA's API cannot take it, so the owner reports it in the MRA portal | No |
| `not_required` | Recorded while MRA invoicing was not connected | No |

- `mode` is the connection that numbered this receipt: `simulated`, `sandbox` or `live`. Print "fiscal receipt" only for `live`.
- Any sale or refund the business's tills have sent is answered. Unknown ids are left out.
- A sale made offline is reported when it reaches the server. Until then its receipt says that the number is pending. MRA's
  signing keys never go to a till.

## Clarifications (from the MobiFinAcc server)
- A sale that already happened is never refused for low stock or a credit limit. It is accepted and raises an alert in MobiFinAcc.
- `rejected` codes: `invalid_payload`, `totals_mismatch`, `unknown_product`, `unknown_customer`, `customer_required`, `unknown_sale`, `refund_exceeds_sale`, `period_closed`, `unknown_type`, `reconciled`.
- Bodies may be gzipped (`Content-Encoding: gzip`). The limit is 1 MB as sent.
- A 409 also carries `last_seq` at the top level. Events before the failing one in the same batch have been recorded.
- `/catalog` returns `full: true` when `since` is missing or cannot be honoured. Replace the whole catalogue then.
- `shift.opened` posts nothing. `cash.moved` posts to "Till movements to classify". `shift.closed` posts only the difference.
- `eft` and `card` go to "Card and EFT clearing", `mobile_money` to "Mobile money".
- Event dates are taken in the server's time zone (`TIME_ZONE`, Africa/Blantyre by default).
- Collections are asked for through MobiPeya, which shows the customer a QR code or link and has no push prompt. The response adds
  `qr_text` and `pay_url` while pending, and `provider` once confirmed. A collection is confirmed only from MobiPeya's own record.
