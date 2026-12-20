# CSSDeals Monitor

Polls CSSDeals' public JSON API (`/api/product`, `/api/category/tree`), stores products in SQLite, and posts new ones to Discord.
No dependencies — needs **Node 22.13+** (or Docker).

## Run
    node server.js            # or: docker compose up -d --build
Open http://localhost:3000 and enter the admin token printed in the console (also in `data/admin_token`).
Then: **Discord** page → paste webhook → *Test*. The first scan only creates a baseline (no notifications).

## Config (env, see `.env.example`)
`ADMIN_TOKEN`, `PORT`, `DATA_DIR`, `CURRENCY_SYMBOL` (default ¥ — set to match the site), `BASELINE_PAGES` (25 pages = 500 newest products), `MAX_PAGES`.

## How it works
- Product identity = CSSDeals' own product `id`. Price/image changes never create a "new" product; disappearing products are kept.
- Scans read newest-first pages and stop at the first page made only of known products (usually 1–2 requests). After downtime it keeps paging (up to `MAX_PAGES`) to catch up.
- Discord sends go through a persistent queue: one row per product (no duplicates), exponential backoff, 429 handling, 8 attempts.
- If the API shape changes or returns nothing, the scan is marked **Error** and shown on the dashboard.
- Webhook is AES-256-GCM encrypted at rest (key in `DATA_DIR/secret.key`), never returned by the API or logged. API requires the admin token; failed logins are rate-limited.

## Deploy
Run behind HTTPS (Caddy/nginx/Cloudflare Tunnel) if exposed to the internet. Back up the `data/` volume.
