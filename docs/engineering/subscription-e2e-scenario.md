# Subscription payment and extension: final scenario

Runbook for one controlled end-to-end check of the monthly subscription
(CamPay Mobile Money -> payment-orchestrator -> entitlement-service -> Notify).
It is written to be re-run; it has **not** been executed with real money.

## Rules

- **Phase A needs no money and no agreement beyond the usual.** **Phase B moves
  real money (1 500 XAF) and must not start without the owner's explicit yes,
  given in the session that runs it.**
- Never write a secret or a full phone number in a trace; mask phones as
  `+2376••••56`. Secrets stay in the shell environment or the VPS env files.
- Label every result `SIMULATED` (tests, synthetic data) or `PRODUCTION`
  (observed on the deployed services). Do not mix them.

## Prerequisites

| Item | Check |
|---|---|
| Orchestrator | `GET {PAY}/health` -> 200 (`PAY=https://eli.trigenys.com/pay`); `SUBSCRIPTION_PLANS=essentiel:1500,pro:3000` |
| CamPay app | dedicated Eli app; webhook `{PAY}/webhooks/campay` (POST); redirect `{PAY}/merci`; webhook key = `CAMPAY_LIVE_WEBHOOK_KEY` |
| Entitlement | test account `acc_e2e_pay` created (trial) with `POST /v1/entitlements`; note `ends_at` before |
| Notify | tenant for the test account, entitlement webhook configured, owner number = the tester's own (masked) |
| Prices | orchestrator list equals `lifecycle.config.json` (see *Pricing* in `campay-subscriptions.md`) |

## Phase A: no money (PRODUCTION probes, SIMULATED data)

| # | Action | Expected |
|---|---|---|
| A1 | `POST {PAY}/webhooks/campay` without credentials | 401 |
| A2 | `POST {PAY}/v1/payment-links` with `amount_xaf` = 999 on `essentiel` | 422 `amount_mismatch`, no link |
| A3 | same with `plan=multi` | 422 `unknown_plan` |
| A4 | `GET {PAY}/v1/payments/unknown-ref` (Bearer) | 404 `unknown_reference` |
| A5 | local: `npm test` (orchestrator, entitlement, Notify) | all green; Postgres tests run in CI |

Creating a real payment link (`POST /v1/payment-links` with a valid body) is
**not** in phase A: it creates a live CamPay link. It belongs to phase B.

## Phase B: one real payment (PRODUCTION, 1 500 XAF, owner's yes required)

State the amount, the plan (`essentiel`, 1 month), the account and the paying
number (masked) to the owner and wait for the yes. Then:

| # | Action | Expected |
|---|---|---|
| B1 | `POST {PAY}/v1/payment-links {request_id:"e2e-<date>-01", account_id:"acc_e2e_pay", plan:"essentiel", months:1}` (no `amount_xaf`) | 201, `amount_xaf = 1500` echoed, `link_url`, `reference`, 48 h |
| B2 | replay B1 identically | 200, same `reference`, no second link |
| B3 | owner pays on the link (Mobile Money) | CamPay calls the webhook |
| B4 | orchestrator logs (`sudo docker logs payment-orchestrator-api-1`) | webhook accepted, transaction re-read, `extended` once; no secret, no full phone |
| B5 | `GET {ENTITLEMENT}/v1/entitlements/acc_e2e_pay` | `state=active`, `plan=essentiel`, `ends_at` = max(previous end, now) + 1 month |
| B6 | `GET {PAY}/v1/payments/{reference}` | settled |
| B7 | replay the webhook (CamPay retry or the same call again) | 200, no second extension (`ends_at` unchanged) |
| B8 | Notify `POST /v1/events/entitlement` (state=active, new `ends_at`) | 200 `changed=true`, 2 reminder jobs scheduled for the new due date, the J-7 and J0 jobs of the old one cancelled; no "payment received" message is sent (Notify does not send one today) |
| B9 | replay the same entitlement event | 200 `changed=false`, `scheduled=[]`, `cancelled=0`: no duplicate job (reminder key `renewal_reminder:{account}:{ends_ms}`) |

If the payment fails or stays pending: no extension (`ends_at` unchanged), the
link stays usable until it expires; a later successful retry on the same
reference extends once.

## Failure and rollback

- B3 paid but B5 unchanged: read the orchestrator logs first (`503` from the
  entitlement means CamPay will retry; a manual `GET /v1/payments/{reference}`
  re-settles idempotently). Do not issue a second payment.
- Refund of a real test payment is done in the CamPay dashboard by the owner.
- Cleanup of `acc_e2e_pay` (entitlement, Notify tenant) only with the owner's
  agreement; never touch real tenants.

## Evidence to record (masked)

Date, amount, `reference` (no token), HTTP codes of A1-A4 and B1-B2/B6-B7,
`ends_at` before and after, Notify responses (`changed`, `scheduled`, `cancelled`), memory of the VPS before
and after (`MemAvailable`, swap). Mark each line `SIMULATED` or `PRODUCTION`.
