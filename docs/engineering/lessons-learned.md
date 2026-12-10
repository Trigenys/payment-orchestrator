# Engineering lessons learned

This file is the RAIDER failure-memory log for Payment Orchestrator.

## 2026-10-04 — Bootstrap opened a premature 1.0.0 release PR

### Context and impact

The generic AppFactory service blueprint included a release workflow triggered on every push to `main`. The AppFactory bootstrap commit used a conventional `feat` message, so Release Please immediately opened a `1.0.0` release PR even though the product had no frozen API or provider implementation.

No release was merged or published.

### Root cause

A generic generator embedded a product-level release policy before the product had declared its versioning/readiness policy.

### Resolution

The generated release PR was closed. Payment Orchestrator release automation is manual-only until the public API/SDK contract is explicitly frozen.

### Prevention

Generic service blueprints should avoid automatic semantic releases from bootstrap commits. Release automation must be opt-in or manual until a generated product chooses its release policy.

### General lesson

Repository scaffolding may provide release *mechanics*, but it must not infer release *readiness*.

---

## 2026-10-19 — Managed role creation defaults to administrative privileges

Neon's API-created Postgres role was automatically a member of
`neon_superuser`, with CREATEDB/CREATEROLE. The existing database owner
could not strip those managed grants. This was discovered by inspecting
`pg_roles` and `pg_auth_members` before deploying the database-bound probe.
No Worker used the overprivileged connection.

Created a separate SQL-managed `payments_worker` role with NOINHERIT,
NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS. Granted only
CONNECT, schema USAGE and SELECT on migration versions for the probe,
updated Hyperdrive, then removed the unused API-created role.

Prevention: inspect effective grants and role memberships before binding
any managed database role to a deployed Worker. A dedicated role name
alone does not demonstrate least privilege.

---

## 2026-10-19 — An empty Cloudflare POST can have a body stream

The first deployed contract probe rejected empty authenticated POST requests
because it treated any non-null Request.body as content. Local Request fixtures
had null bodies, masking the platform difference. No database writes occurred
in those rejected requests.

The shared guard now checks an empty stream with a bounded read, rejects actual
content and times out stalled bodies. Added a regression test with a closed
empty ReadableStream, then reran the deployed contract flow successfully.
Platform-boundary tests must include stream shapes observed in production.

The same deployment measured 35 ms / 22 ms CPU for financial confirmation /
replay despite HTTP 200. These exceed the documented Workers Free budget.
The regular processor and cron remain off; successful responses are not a
substitute for checking platform resource limits. See the inbox-runtime report.

---

## 2026-10-20 — A pilot environment leaked into reusable runtime logic

The Fapshi pilot fixed sandbox in the client origin, capability profile,
confirmation, SQL claims and verification-budget constraint. Having a live
service would have required changes at every layer instead of configuration.
No live keys were installed and no live payment was made.

Root cause: sandbox rollout gating was encoded as provider/domain behavior.
The common transport, coordinator and worker now take one explicit environment;
entrypoints select only that environment's credentials, identities and database.
Legacy sandbox entrypoints delegate to the shared implementation. Migration 006
preserves sandbox attempts while allowing an independently scoped live budget.

Prevention: contract tests cover both modes, missing live configuration and
cross-environment calls. PostgreSQL tests deliberately reuse a PSP reference and
service name across modes to prove inbox, binding, quota and effect isolation.
An account's availability and a deployment's activation belong in configuration,
not in a fork of the payment algorithm.


## 2026-12-09 — A request body was JSON-encoded twice, and a callback status was trusted

Context: the subscription work added a client calling the entitlement service
through `ProviderHttpClient`, and a CamPay webhook that can claim a payment status.

Root cause: `FetchProviderHttpClient` already serializes `body`; passing a
pre-stringified body sent a JSON string, which a strict receiver rejects. Separately,
a webhook query string is attacker-controllable until proven otherwise, and
CamPay's callback claim layout is not documented well enough to rely on.

Resolution: the entitlement client passes an object. The webhook verifies the
HS256 signature, then ignores the claimed status and re-reads the transaction from
the CamPay API; only a SUCCESSFUL answer whose external reference, amount and
currency match the stored intent triggers the idempotent extension.

Prevention: a test asserts the entitlement request body is an object; tests prove
a forged "SUCCESSFUL" callback with a PENDING API answer never extends, and that a
replay is a no-op keyed by the PSP reference.

General lesson: a callback is a hint to re-read, never a source of truth for
money; and check who serializes a body before serializing it yourself.

---

## 2026-12-10 — Subscription rollout: prices, stale deploys and orphaned commits

### Context and impact

Rolling the CamPay subscription flow to the VPS surfaced four near misses. None
moved money; each cost time or could have shipped a wrong amount.

1. Plan prices were configured in three places (orchestrator, entitlement,
   Notify settings) and a caller-supplied `amount_xaf` was the only price source.
   A drifting copy would have charged the wrong amount.
2. Commits pushed to a PR branch after the PR had been squash-merged were
   orphaned and had to be cherry-picked onto a new branch.
3. The deployed image lagged behind `main`, and `campay.env` (loaded after
   `api.env`) silently overrode `CAMPAY_API_ENABLED`, so the file that looked
   authoritative was not.
4. A repository-wide `grep` over the whole projects directory timed out and
   hid the real answer; on the VPS `docker` needs `sudo` for the unprivileged user.

### Root cause

No single owner for prices; no check of PR state before pushing; no record of
env file load order or of which `main` commit the image was built from.

### Resolution

`SUBSCRIPTION_PLANS` takes `name:monthlyPriceXaf`; for a priced plan the amount
is computed server side and a mismatching caller amount is refused with 422
`amount_mismatch`. Prices were checked equal to the entitlement catalogue
(`lifecycle.config.json`). The deploy was rebuilt from `main` with a backup of
`dist` and `api.env`.

### Prevention

- Tests: a priced plan accepts only price × months; an unpriced plan still
  requires `amount_xaf`.
- Checklist before pushing to an existing PR branch: `gh pr view <n> --json state`.
- Checklist before a deploy: note the `main` SHA built, list every env file in
  `compose.yml` in load order, and read the effective value from the running
  container, not from one file.
- Scope greps to the repositories concerned; use `sudo docker` on the VPS.

### General lesson

A price has one owner and is computed, not echoed from the caller; a config
value is what the running process sees, not what one file says; and a merged
PR is closed for pushes.

---

Future meaningful failures and near misses must record:
- context and impact;
- root cause;
- resolution;
- recurrence-prevention guardrail;
- generalized lesson when applicable.
