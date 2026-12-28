# EKBN finance apps

| App | What it does | Folder |
| --- | --- | --- |
| **EKBN MobiFinAcc App** | Finance and accounting on a phone | [`mobifinacc/`](mobifinacc/README.md) |
| **MobiPOS** | Point of sale for tills, works offline | [`mobipos/`](mobipos/README.md) |

They share one API: [`docs/mobipos-sync-api-v1.md`](docs/mobipos-sync-api-v1.md). One server runs both, with MobiPOS at `/pos/`:

```sh
cd mobifinacc && npm install && npm start
```

Then open http://localhost:8080. Setup, payments, backup and hosting are in [`mobifinacc/README.md`](mobifinacc/README.md).

Also here: [putting it on cPanel](docs/cpanel.md), and the [MRA invoicing API for client businesses](docs/mra-invoicing-api-v1.md).

This is a first version. Payments go through a test gateway until MobiPeya handles real money.
