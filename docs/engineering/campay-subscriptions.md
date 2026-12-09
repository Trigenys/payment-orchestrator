# CamPay subscription payments

Monthly subscription collection by Mobile Money (Cameroon) through CamPay
hosted payment links. Sandbox by default; nothing here creates an account,
deploys, or needs a real secret to run the tests.

## Flow

1. The caller (the assistant backend) calls `POST /v1/payment-links`.
2. A 48 h CamPay link is returned; `request_id` makes creation idempotent.
3. CamPay calls `/webhooks/campay` (GET or POST) when the payer acts.
4. The service verifies the signature, then **re-reads the transaction from the
   CamPay API** and ignores the status carried by the callback.
5. Only `SUCCESSFUL` matching the stored intent (external reference, amount in
   XAF, currency) calls the entitlement service `extend` with
   `payment_ref = <CamPay reference>`. A duplicate delivery is a no-op.
6. "j'ai payé" maps to `GET /v1/payments/{reference}`: it re-reads and settles,
   but never extends without a confirmed payment.

## Shared CamPay application (Xeption)

CamPay notifies a single webhook URL per application. When subscriptions use the
Xeption application, its `payment-webhook` handler relays every callback whose
`external_reference` starts with `TRGSUB-` to `/webhooks/campay`, with the
`Authorization: Token <webhook key>` header. The external reference sent to
CamPay is `TRGSUB-<request_id>`, so `request_id` is limited to 93 characters.
A relayed callback carries no authority: the transaction is re-read from CamPay.

## Endpoints

| Route | Auth | Notes |
| --- | --- | --- |
| `POST /v1/payment-links` | Bearer internal token | `{request_id, account_id, plan, months, amount_xaf, phone?}` -> 201 `{request_id, reference, link_url, expires_at, status}`; replay -> 200 + `idempotent-replay: true`; 409 `request_id_conflict`; 422 `unknown_plan` |
| `GET /v1/payments/{reference}` | Bearer internal token | 200 status view, 404 `unknown_reference`, 503 when CamPay is unreachable |
| `GET/POST /webhooks/campay` | Signature (JWT HS256, webhook key) or `Authorization: Token <webhook key>` header (as in the Xeption handler) | 401 bad signature, 503 so CamPay retries when entitlement is down, 404 unknown reference |

## Secrets and configuration to create (none exist yet)

Enabled only with `CAMPAY_API_ENABLED=true`. `<ENV>` is `SANDBOX` (default) or `LIVE`.

- `CAMPAY_<ENV>_TOKEN`, or `CAMPAY_<ENV>_USERNAME` + `CAMPAY_<ENV>_PASSWORD`
- `CAMPAY_<ENV>_WEBHOOK_KEY` (>= 16 chars; configured in the CamPay dashboard)
- `PAYMENT_<ENV>_INTERNAL_TOKEN` (>= 32 chars; shared with the caller)
- `PAYMENT_<ENV>_PROJECT_ID`, `PAYMENT_<ENV>_MERCHANT_ID`
- `SUBSCRIPTION_ENTITLEMENT_URL` (https) and `SUBSCRIPTION_ENTITLEMENT_TOKEN`
  (>= 32 chars; must be one of the entitlement service's `SERVICE_TOKENS`)
- `CAMPAY_REDIRECT_URL` (https), optional `SUBSCRIPTION_PLANS` (comma list)

Live never falls back to sandbox values. Apply migration
`007_campay_payment_links`; `/ready` requires it only when CamPay is enabled.

## Known uncertainty

CamPay's webhook authentication and claim layout are only partly documented.
The `signature` is checked as an HS256 JWT keyed by the webhook key (claims that
are present are compared with the callback parameters), but the decision never
depends on it alone: the mandatory API re-read is the source of truth.
Validate against the CamPay sandbox before enabling live.

## Safety properties (tested)

- No extension on pending, failed, mismatching or unreadable transactions.
- One extension per reference; entitlement outage -> 503 -> retried callback heals.
- An ambiguous link-creation failure never mints a second link.
- No full phone number or secret is stored or logged (`+2376••••56`).

## Not verified here

The Postgres store and migration 007 are covered by a test gated on
`POSTGRES_TEST_URL`; it was skipped locally (no Postgres or working Docker).
Run it once against a capped Postgres before first deployment.
