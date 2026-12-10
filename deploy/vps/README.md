# Self-hosted deployment (Docker Compose on a VPS)

Postgres 16 + API, memory and CPU capped, API bound to `127.0.0.1:8799` behind a reverse proxy.

1. `cp db.env.example db.env`, `cp api.env.example api.env`, fill the secrets (files `chmod 600`); `touch campay.env`.
2. At the repo root: `npm install && npm run build` (the image ships `dist/`); then here: `docker compose build && docker compose up -d db`
3. Migrations (idempotent): `docker compose run --rm api node dist/src/storage/postgres/migrate.js`
4. `docker compose up -d api` then `curl 127.0.0.1:8799/health`.
5. CamPay keys are set by the operator, never pasted in a shell history:
   `printf %s "$KEY" | sudo ./set-campay-key.sh CAMPAY_LIVE_TOKEN` (same for `CAMPAY_LIVE_WEBHOOK_KEY`).
   The script writes `campay.env` (600), and once a token and a webhook key are both present it sets
   `CAMPAY_API_ENABLED=true` (loaded after `api.env`, so it wins) and restarts the API.

Reverse proxy example (Caddy): `handle_path /pay/* { request_body { max_size 64KB } reverse_proxy 127.0.0.1:8799 }`.
CamPay callback URL: `https://<host>/pay/webhooks/campay` (POST).
