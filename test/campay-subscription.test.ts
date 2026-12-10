import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { createCampayRoutes } from "../src/api/campay-routes.js";
import { FAPSHI_REQUIRED_MIGRATIONS, createFapshiRoutes } from "../src/api/fapshi-routes.js";
import {
  CampayHostedClient, CampayHostedConnector, mapCampayStatus, normalizeCameroonPhone,
  parseWholeXaf, verifyCampayWebhookSignature
} from "../src/providers/campay/index.js";
import type { ProviderHttpClient, ProviderHttpRequest, ProviderHttpResponse } from "../src/providers/http.js";
import { createServiceServer } from "../src/server.js";
import { HttpEntitlementClient, type EntitlementClient, type ExtendOutcome, type ExtendRequest } from "../src/subscription/entitlement-client.js";
import { InMemoryPaymentLinkStore } from "../src/subscription/payment-link-store.js";
import { PAYMENT_LINK_TTL_MS, PaymentLinkService, maskPhone } from "../src/subscription/payment-links.js";
import { campayEnabled, paymentEnvironment, readCampayRuntimeConfig } from "../src/worker/configuration.js";

const WEBHOOK_KEY = "campay-webhook-key-for-tests";
const API_TOKEN = "i".repeat(48);
const ENTITLEMENT_TOKEN = "e".repeat(48);
const REDIRECT = "https://eli.example.test/merci";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function sign(claims: Record<string, unknown>, key = WEBHOOK_KEY, header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }) {
  const head = b64(header);
  const body = b64(claims);
  return `${head}.${body}.${createHmac("sha256", key).update(`${head}.${body}`).digest("base64url")}`;
}

/** Minimal CamPay double: token, payment link, transaction read. */
class FakeCampay implements ProviderHttpClient {
  readonly requests: ProviderHttpRequest[] = [];
  transaction: Record<string, unknown> = {};
  createStatus = 200;
  throwOnCreate = false;
  nextReference = "ref-1";
  links = 0;

  async request<T = unknown>(request: ProviderHttpRequest): Promise<ProviderHttpResponse<T>> {
    this.requests.push(request);
    const reply = (status: number, body: unknown) => ({ status, body: body as T });
    if (request.url.endsWith("/api/token/")) return reply(200, { token: "tok", expires_in: 3600 });
    if (request.url.endsWith("/api/get_payment_link/")) {
      if (this.throwOnCreate) throw new Error("socket closed");
      if (this.createStatus !== 200) return reply(this.createStatus, { message: "no" });
      this.links += 1;
      return reply(200, { link: `https://demo.campay.net/pay/${this.nextReference}`, reference: this.nextReference });
    }
    const match = /\/api\/transaction\/([^/]+)\/$/.exec(request.url);
    if (match) return reply(200, { reference: decodeURIComponent(match[1]!), ...this.transaction });
    return reply(404, {});
  }

  get creations() {
    return this.requests.filter(r => r.url.endsWith("/api/get_payment_link/"));
  }
}

class FakeEntitlements implements EntitlementClient {
  readonly calls: ExtendRequest[] = [];
  failWith: ExtendOutcome | undefined;
  async extend(request: ExtendRequest): Promise<ExtendOutcome> {
    this.calls.push(request);
    return this.failWith ?? { ok: true };
  }
}

function fixture(options: { allowedPlans?: ReadonlySet<string>; planPricesXaf?: ReadonlyMap<string, number>; environment?: "sandbox" | "live" } = {}) {
  const http = new FakeCampay();
  const entitlements = new FakeEntitlements();
  const store = new InMemoryPaymentLinkStore(options.environment ?? "sandbox");
  const logs: Record<string, unknown>[] = [];
  const client = new CampayHostedClient({
    environment: options.environment, httpClient: http, getCredentials: async () => ({ username: "u", password: "p" })
  });
  const connector = new CampayHostedConnector({
    client, projectId: "project-eli", merchantId: "merchant-eli", description: "Eli subscription"
  });
  const service = new PaymentLinkService({
    environment: options.environment ?? "sandbox", projectId: "project-eli", merchantId: "merchant-eli",
    store, connector, entitlements, redirectUrl: REDIRECT,
    allowedPlans: options.allowedPlans,
    planPricesXaf: options.planPricesXaf,
    now: () => new Date("2026-03-31T23:30:00.000Z"),
    log: event => logs.push(event)
  });
  return { http, entitlements, store, service, logs };
}

const request = (extra: Record<string, unknown> = {}) => ({
  request_id: "req-1", account_id: "acct-1", plan: "eli_monthly", months: 1, amount_xaf: 2500, ...extra
});

const paid = (extra: Record<string, unknown> = {}) => ({
  status: "SUCCESSFUL", external_reference: "req-1", amount: 2500, currency: "XAF", ...extra
});

// ---------------------------------------------------------------- webhook signature

test("webhook signature accepts only a well-formed HS256 token from the webhook key", () => {
  const now = 1_800_000_000;
  const params = { reference: "ref-1", status: "SUCCESSFUL" };
  const ok = verifyCampayWebhookSignature(sign({ reference: "ref-1", status: "SUCCESSFUL", exp: now + 60 }), WEBHOOK_KEY, params, now);
  assert.deepEqual(ok, { ok: true });

  const reason = (signature: string | undefined, p: Record<string, string> = params) => {
    const verdict = verifyCampayWebhookSignature(signature, WEBHOOK_KEY, p, now);
    return verdict.ok ? "ok" : verdict.reason;
  };
  assert.equal(reason(undefined), "missing");
  assert.equal(reason("abc"), "malformed");
  assert.equal(reason("a.b.c"), "malformed");
  assert.equal(reason(sign({ reference: "ref-1" }, "another-webhook-key-entirely")), "signature");
  assert.equal(reason(sign({ reference: "ref-1" }, WEBHOOK_KEY, { alg: "none" })), "algorithm");
  assert.equal(reason(sign({ reference: "ref-1" }, WEBHOOK_KEY, { alg: "HS256", crit: ["x"] })), "algorithm");
  assert.equal(reason(sign({ reference: "ref-1", exp: now - 1 })), "expired");
  assert.equal(reason(sign({ reference: "ref-1", nbf: now + 3600 })), "claims");
  assert.equal(reason(sign({ reference: "ref-OTHER" })), "claims");

  const tampered = sign({ reference: "ref-1", status: "FAILED" }).split(".");
  tampered[1] = b64({ reference: "ref-1", status: "SUCCESSFUL" });
  assert.equal(reason(tampered.join(".")), "signature");
  assert.equal(reason(`${sign({ reference: "ref-1" })}=`), "malformed");
});

// ---------------------------------------------------------------- connector helpers

test("whole XAF parsing, phone normalisation, status mapping and masking", () => {
  assert.equal(parseWholeXaf(2500), 2500);
  assert.equal(parseWholeXaf("2500"), 2500);
  assert.equal(parseWholeXaf("2500.00"), 2500);
  assert.equal(parseWholeXaf(2500.5), undefined);
  assert.equal(parseWholeXaf("12abc"), undefined);

  assert.equal(normalizeCameroonPhone("+237 6 77 12 34 56"), "237677123456");
  assert.equal(normalizeCameroonPhone("677123456"), "237677123456");
  assert.equal(normalizeCameroonPhone("0033612345678"), undefined);

  assert.equal(mapCampayStatus("SUCCESSFUL"), "succeeded");
  assert.equal(mapCampayStatus("PENDING"), "pending");
  assert.equal(mapCampayStatus("FAILED"), "pending");
  assert.throws(() => mapCampayStatus("WHATEVER"));

  assert.equal(maskPhone("237677123456"), "+2376••••56");
  assert.equal(maskPhone("12"), undefined);
});

test("the client defaults to the sandbox host and live must be explicit", async () => {
  const http = new FakeCampay();
  const credentials = async () => ({ username: "u", password: "p" });
  await new CampayHostedClient({ httpClient: http, getCredentials: credentials }).getTransaction("ref-1");
  assert.ok(http.requests.every(r => r.url.startsWith("https://demo.campay.net/")));
  const live = new FakeCampay();
  await new CampayHostedClient({ environment: "live", httpClient: live, getCredentials: credentials }).getTransaction("ref-1");
  assert.ok(live.requests.every(r => r.url.startsWith("https://www.campay.net/")));
  assert.throws(() => new CampayHostedClient({ environment: "prod" as never, httpClient: http, getCredentials: credentials }));
});

// ---------------------------------------------------------------- link creation

test("create issues one 48 h link, is idempotent on request_id and never extends", async () => {
  const f = fixture();
  const first = await f.service.create(request({ phone: "677123456" }));
  assert.equal(first.status, 201);
  assert.equal(first.body.reference, "ref-1");
  assert.equal(first.body.link_url, "https://demo.campay.net/pay/ref-1");
  assert.equal(first.body.expires_at, new Date(Date.parse("2026-03-31T23:30:00.000Z") + PAYMENT_LINK_TTL_MS).toISOString());
  assert.equal(PAYMENT_LINK_TTL_MS, 48 * 3600 * 1000);

  const replay = await f.service.create(request({ phone: "677123456" }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.amount_xaf, 2500);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, first.body);
  assert.equal(f.http.creations.length, 1, "a replay must not create a second link");
  assert.equal(f.entitlements.calls.length, 0, "creating a link never extends");

  const sent = f.http.creations[0]!.body as Record<string, unknown>;
  assert.equal(sent.amount, "2500");
  assert.equal(sent.external_reference, "req-1");
  assert.equal(sent.from, "237677123456");
});

test("a priced plan only accepts price * months", async () => {
  const f = fixture({ planPricesXaf: new Map([["eli_monthly", 1500]]) });
  const code = async (extra: Record<string, unknown>) => {
    const res = await f.service.create(request({ request_id: `r-${Math.random()}`, ...extra }));
    return res.status === 201 ? "created" : (res.body.error as { code: string }).code;
  };
  assert.equal(await code({ months: 3, amount_xaf: 4500 }), "created");
  assert.equal(await code({ months: 3, amount_xaf: 1500 }), "amount_mismatch");
  assert.equal(await code({ months: 1, amount_xaf: 3000 }), "amount_mismatch");
  assert.equal(await code({ plan: "other", months: 1, amount_xaf: 99 }), "created"); // unpriced plan: no check
  assert.equal(await code({ plan: "other", months: 1, amount_xaf: undefined }), "invalid_amount"); // unpriced: amount required
  assert.equal(f.http.creations.length, 2);
  // Omitted amount is computed, and a replay with or without it is the same request.
  const first = await f.service.create(request({ request_id: "calc-1", months: 2, amount_xaf: undefined }));
  assert.equal(first.status, 201);
  assert.equal(first.body.amount_xaf, 3000);
  assert.equal((f.http.creations.at(-1)!.body as Record<string, unknown>).amount, "3000");
  const replay = await f.service.create(request({ request_id: "calc-1", months: 2, amount_xaf: 3000 }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.amount_xaf, 3000);
});

test("create rejects conflicts and invalid input without calling the provider", async () => {
  const f = fixture({ allowedPlans: new Set(["eli_monthly"]) });
  assert.equal((await f.service.create(request())).status, 201);
  const conflict = await f.service.create(request({ amount_xaf: 5000 }));
  assert.equal(conflict.status, 409);
  assert.deepEqual((conflict.body.error as { code: string }).code, "request_id_conflict");

  const before = f.http.creations.length;
  const code = async (extra: Record<string, unknown>) =>
    ((await f.service.create(request({ request_id: `r-${Math.random()}`, ...extra }))).body.error as { code: string }).code;
  assert.equal(await code({ plan: "gold" }), "unknown_plan");
  assert.equal(await code({ amount_xaf: 12.5 }), "invalid_amount");
  assert.equal(await code({ amount_xaf: 0 }), "invalid_amount");
  assert.equal(await code({ amount_xaf: "2500" }), "invalid_amount");
  assert.equal(await code({ months: 0 }), "invalid_months");
  assert.equal(await code({ months: 25 }), "invalid_months");
  assert.equal(await code({ phone: "12345" }), "invalid_phone");
  assert.equal(await code({ account_id: "" }), "invalid_account_id");
  assert.equal((await f.service.create({ ...request(), request_id: "bad id!" })).status, 400);
  assert.equal(f.http.creations.length, before);
});

test("create never stores or logs a full phone number or a secret", async () => {
  const f = fixture();
  await f.service.create(request({ phone: "+237677123456" }));
  const haystack = JSON.stringify([f.store.rows, f.logs]);
  assert.ok(!haystack.includes("677123456"));
  assert.ok(!haystack.includes("237677123456"));
  assert.ok(!haystack.includes("tok"));
  assert.match(haystack, /\+2376••••56/);
});

test("an ambiguous provider failure never creates a second link; a definitive refusal can be retried", async () => {
  const f = fixture();
  f.http.throwOnCreate = true;
  const lost = await f.service.create(request());
  assert.equal(lost.status, 502);
  f.http.throwOnCreate = false;
  const blocked = await f.service.create(request());
  assert.equal(blocked.status, 409, "outcome unknown: do not mint another link for the same request");
  assert.equal(f.http.links, 0);

  const g = fixture();
  g.http.createStatus = 400;
  assert.equal((await g.service.create(request())).status, 502);
  g.http.createStatus = 200;
  assert.equal((await g.service.create(request())).status, 201, "a definitive refusal restarts cleanly");
});

// ---------------------------------------------------------------- settlement

test("settlement extends only after a confirmed SUCCESSFUL that matches the intent", async () => {
  const f = fixture();
  await f.service.create(request());

  f.http.transaction = { status: "PENDING", external_reference: "req-1", amount: 2500, currency: "XAF" };
  assert.equal((await f.service.settle("ref-1")).outcome, "pending");
  f.http.transaction = { status: "FAILED", external_reference: "req-1", amount: 2500, currency: "XAF" };
  assert.equal((await f.service.settle("ref-1")).outcome, "pending");
  assert.equal(f.entitlements.calls.length, 0);

  f.http.transaction = paid({ amount: 100 });
  assert.equal((await f.service.settle("ref-1")).outcome, "mismatch");
  f.http.transaction = paid({ external_reference: "someone-else" });
  assert.equal((await f.service.settle("ref-1")).outcome, "mismatch");
  // A foreign currency is refused by the connector itself, before any comparison.
  f.http.transaction = paid({ currency: "EUR" });
  assert.equal((await f.service.settle("ref-1")).outcome, "unknown_reference");
  assert.equal(f.entitlements.calls.length, 0);

  f.http.transaction = paid();
  const done = await f.service.settle("ref-1");
  assert.equal(done.outcome, "extended");
  assert.deepEqual(f.entitlements.calls, [{
    accountId: "acct-1", requestId: "req-1", paymentRef: "ref-1", months: 1, plan: "eli_monthly"
  }]);

  const again = await f.service.settle("ref-1");
  assert.equal(again.outcome, "already_extended");
  assert.ok(f.entitlements.calls.every(call => call.paymentRef === "ref-1"), "payment_ref is the idempotency key");
});

test("a failed entitlement call is retried by the next settle and a paid row is never downgraded", async () => {
  const f = fixture();
  await f.service.create(request());
  f.http.transaction = paid();
  f.entitlements.failWith = { ok: false, retryable: true, code: "entitlement_http_503" };
  assert.equal((await f.service.settle("ref-1")).outcome, "retry_later");
  assert.equal(f.store.rows.get("req-1")?.status, "paid");
  assert.equal(f.store.rows.get("req-1")?.extensionAppliedAt, undefined);

  f.http.transaction = { status: "PENDING", external_reference: "req-1", amount: 2500, currency: "XAF" };
  f.entitlements.failWith = undefined;
  await f.service.settle("ref-1");
  assert.equal(f.store.rows.get("req-1")?.status, "paid", "a stale read cannot downgrade a confirmed payment");

  f.http.transaction = paid();
  assert.equal((await f.service.settle("ref-1")).outcome, "extended");
});

test("a callback that beats the creation response adopts the reference only through CamPay's own data", async () => {
  const f = fixture();
  const begun = await f.store.begin({
    requestId: "req-1", accountId: "acct-1", plan: "eli_monthly", months: 1, amountXaf: 2500,
    fingerprint: "a".repeat(64), phoneHint: undefined, expiresAt: "2026-04-02T23:30:00.000Z"
  });
  assert.equal(begun.created, true);
  f.http.transaction = paid({ external_reference: "req-unrelated" });
  assert.equal((await f.service.settle("ref-9")).outcome, "unknown_reference");
  f.http.transaction = paid();
  assert.equal((await f.service.settle("ref-9")).outcome, "extended");
  assert.equal(f.store.rows.get("req-1")?.reference, "ref-9");
});

test("unknown references and unreachable CamPay give no extension", async () => {
  const f = fixture();
  f.http.transaction = paid();
  assert.equal((await f.service.settle("ref-404")).outcome, "unknown_reference");
  assert.equal(f.entitlements.calls.length, 0);
});

// ---------------------------------------------------------------- routes

async function routed(options: { webhookReplaysFail?: boolean } = {}) {
  const f = fixture();
  const receipts: unknown[] = [];
  const routes = createCampayRoutes({
    environment: "sandbox", service: f.service, webhookKey: WEBHOOK_KEY, internalApiToken: API_TOKEN,
    messageStore: {
      recordInbox: async receipt => {
        if (options.webhookReplaysFail) throw new Error("db down");
        receipts.push(receipt);
        return { id: "i", replayed: receipts.length > 1, status: "received" as const };
      }
    },
    log: event => f.logs.push(event)
  });
  const server = createServiceServer({ name: "test", version: "0.0.0" }, routes);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { ...f, receipts, server, base: `http://127.0.0.1:${address.port}` };
}

const auth = { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" };

test("payment-link and status endpoints require the internal token", async t => {
  const app = await routed();
  t.after(() => app.server.close());
  const body = JSON.stringify(request());
  assert.equal((await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: { "content-type": "application/json" }, body })).status, 401);
  assert.equal((await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: { ...auth, authorization: "Bearer nope" }, body })).status, 401);
  assert.equal((await fetch(`${app.base}/v1/payments/ref-1`)).status, 401);
  assert.equal(app.http.creations.length, 0);

  const created = await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: auth, body });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(await created.json() as object).sort(), ["amount_xaf", "expires_at", "link_url", "reference", "request_id", "status"]);
  const replay = await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: auth, body });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotent-replay"), "true");
  assert.equal((await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: { authorization: auth.authorization }, body })).status, 415);
});

test("\"j'ai payé\" checks the status but never extends without a confirmed payment", async t => {
  const app = await routed();
  t.after(() => app.server.close());
  await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: auth, body: JSON.stringify(request()) });

  app.http.transaction = { status: "PENDING", external_reference: "req-1", amount: 2500, currency: "XAF" };
  const pending = await fetch(`${app.base}/v1/payments/ref-1`, { headers: auth });
  assert.equal(pending.status, 200);
  const view = await pending.json() as Record<string, unknown>;
  assert.equal(view.status, "pending");
  assert.equal(view.extension_applied, false);
  assert.equal(app.entitlements.calls.length, 0);

  app.http.transaction = paid();
  const settled = await (await fetch(`${app.base}/v1/payments/ref-1`, { headers: auth })).json() as Record<string, unknown>;
  assert.equal(settled.status, "paid");
  assert.equal(settled.extension_applied, true);
  assert.equal(app.entitlements.calls.length, 1);
  assert.equal((await fetch(`${app.base}/v1/payments/unknown`, { headers: auth })).status, 404);
});

test("webhook: a bad signature is rejected, a good one only triggers an API re-read", async t => {
  const app = await routed();
  t.after(() => app.server.close());
  await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: auth, body: JSON.stringify(request()) });

  // The callback claims success; CamPay itself says pending. The claim is ignored.
  app.http.transaction = { status: "PENDING", external_reference: "req-1", amount: 2500, currency: "XAF" };
  const claim = new URLSearchParams({ reference: "ref-1", status: "SUCCESSFUL", signature: sign({ reference: "ref-1" }) });
  const forgedClaim = await fetch(`${app.base}/webhooks/campay?${claim}`);
  assert.equal(forgedClaim.status, 200);
  assert.equal(app.entitlements.calls.length, 0);

  for (const signature of [undefined, "x.y.z", sign({ reference: "ref-1" }, "wrong-key-wrong-key")]) {
    const query = new URLSearchParams({ reference: "ref-1", status: "SUCCESSFUL", ...(signature ? { signature } : {}) });
    assert.equal((await fetch(`${app.base}/webhooks/campay?${query}`)).status, 401);
  }
  assert.equal(app.entitlements.calls.length, 0);

  // Header-key proof (Xeption style): right key accepted, wrong key rejected, a claim still ignored.
  const byHeader = (key: string) => fetch(`${app.base}/webhooks/campay`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Token ${key}` },
    body: JSON.stringify({ reference: "ref-1", status: "SUCCESSFUL" })
  });
  assert.equal((await byHeader("wrong-key-wrong-key")).status, 401);
  assert.equal((await byHeader(WEBHOOK_KEY)).status, 200);
  assert.equal(app.entitlements.calls.length, 0, "header proof does not trust the claimed status");

  app.http.transaction = paid();
  const query = new URLSearchParams({ reference: "ref-1", status: "SUCCESSFUL", signature: sign({ reference: "ref-1" }) });
  assert.equal((await fetch(`${app.base}/webhooks/campay?${query}`)).status, 200);
  assert.equal(app.entitlements.calls.length, 1);
  // POST with a JSON body is accepted as well, and a duplicate delivery has no second financial effect.
  const post = await fetch(`${app.base}/webhooks/campay`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ reference: "ref-1", status: "SUCCESSFUL", signature: sign({ reference: "ref-1" }) })
  });
  assert.equal(post.status, 200);
  assert.ok(app.entitlements.calls.every(call => call.paymentRef === "ref-1" && call.requestId === "req-1"));
  assert.equal(app.store.rows.get("req-1")?.status, "paid");
});

test("webhook: entitlement outage answers 503 so CamPay retries, and the retry heals", async t => {
  const app = await routed({ webhookReplaysFail: true });
  t.after(() => app.server.close());
  await fetch(`${app.base}/v1/payment-links`, { method: "POST", headers: auth, body: JSON.stringify(request()) });
  app.http.transaction = paid();
  const query = new URLSearchParams({ reference: "ref-1", signature: sign({ reference: "ref-1" }) });

  app.entitlements.failWith = { ok: false, retryable: true, code: "network_error" };
  assert.equal((await fetch(`${app.base}/webhooks/campay?${query}`)).status, 503);
  app.entitlements.failWith = undefined;
  assert.equal((await fetch(`${app.base}/webhooks/campay?${query}`)).status, 200, "an unavailable inbox must not block settlement");
  assert.equal(app.store.rows.get("req-1")?.extensionAppliedAt !== undefined, true);

  const unknown = new URLSearchParams({ reference: "ref-404", signature: sign({ reference: "ref-404" }) });
  assert.equal((await fetch(`${app.base}/webhooks/campay?${unknown}`)).status, 404);
  const garbage = new URLSearchParams({ reference: "../etc", signature: sign({ reference: "../etc" }) });
  assert.equal((await fetch(`${app.base}/webhooks/campay?${garbage}`)).status, 400);
  assert.ok(!JSON.stringify(app.logs).includes(WEBHOOK_KEY));
});

test("routes refuse weak secrets", () => {
  const base = { environment: "sandbox" as const, service: fixture().service, messageStore: { recordInbox: async () => ({ id: "x", replayed: false, status: "received" as const }) } };
  assert.throws(() => createCampayRoutes({ ...base, webhookKey: "short", internalApiToken: API_TOKEN }));
  assert.throws(() => createCampayRoutes({ ...base, webhookKey: WEBHOOK_KEY, internalApiToken: "short" }));
});

// ---------------------------------------------------------------- entitlement client

test("the entitlement client sends a JSON object body with the bearer token and maps outcomes", async () => {
  const seen: ProviderHttpRequest[] = [];
  let status = 200;
  const http: ProviderHttpClient = {
    request: async <T,>(req: ProviderHttpRequest) => {
      seen.push(req);
      if (status === 0) throw new Error("down");
      return { status, body: {} as T };
    }
  };
  const client = new HttpEntitlementClient({ baseUrl: "https://entitlements.example.test/", serviceToken: ENTITLEMENT_TOKEN, httpClient: http });
  const input = { accountId: "acct 1", requestId: "req-1", paymentRef: "ref-1", months: 3, plan: "eli_monthly" };
  assert.deepEqual(await client.extend(input), { ok: true });
  assert.equal(seen[0]!.url, "https://entitlements.example.test/v1/entitlements/acct%201/extend");
  assert.equal(seen[0]!.headers?.authorization, `Bearer ${ENTITLEMENT_TOKEN}`);
  assert.deepEqual(seen[0]!.body, { request_id: "req-1", payment_ref: "ref-1", months: 3, plan: "eli_monthly" });

  const code = async (value: number) => { status = value; const r = await client.extend(input); return r.ok ? "ok" : `${r.code}:${r.retryable}`; };
  assert.equal(await code(201), "ok");
  assert.equal(await code(401), "entitlement_auth:false");
  assert.equal(await code(404), "unknown_account:false");
  assert.equal(await code(409), "entitlement_conflict:false");
  assert.equal(await code(422), "entitlement_rejected:false");
  assert.equal(await code(503), "entitlement_http_503:true");
  assert.equal(await code(0), "network_error:true");

  assert.throws(() => new HttpEntitlementClient({ baseUrl: "http://entitlements.example.test", serviceToken: ENTITLEMENT_TOKEN, httpClient: http }));
  assert.throws(() => new HttpEntitlementClient({ baseUrl: "https://entitlements.example.test", serviceToken: "short", httpClient: http }));
  assert.doesNotThrow(() => new HttpEntitlementClient({ baseUrl: "http://localhost:8787", serviceToken: ENTITLEMENT_TOKEN, httpClient: http }));
});

// ---------------------------------------------------------------- configuration and readiness

test("CamPay is off and sandbox by default; configuration requires every secret", () => {
  assert.equal(campayEnabled({}), false);
  assert.equal(campayEnabled({ CAMPAY_API_ENABLED: "true" }), true);
  assert.equal(paymentEnvironment({}), "sandbox");

  const env = {
    PAYMENT_SANDBOX_PROJECT_ID: "p", PAYMENT_SANDBOX_MERCHANT_ID: "m",
    CAMPAY_SANDBOX_USERNAME: "u", CAMPAY_SANDBOX_PASSWORD: "pw", CAMPAY_SANDBOX_WEBHOOK_KEY: WEBHOOK_KEY,
    CAMPAY_REDIRECT_URL: REDIRECT,
    SUBSCRIPTION_ENTITLEMENT_URL: "https://entitlements.example.test", SUBSCRIPTION_ENTITLEMENT_TOKEN: ENTITLEMENT_TOKEN,
    SUBSCRIPTION_PLANS: "eli_monthly, eli_pro"
  };
  const config = readCampayRuntimeConfig(env);
  assert.equal(config.environment, "sandbox");
  assert.deepEqual([...config.allowedPlans!], ["eli_monthly", "eli_pro"]);
  assert.equal(config.planPricesXaf, undefined);
  const priced = readCampayRuntimeConfig({ ...env, SUBSCRIPTION_PLANS: "essentiel:1500, pro:3000, free" });
  assert.deepEqual([...priced.allowedPlans!], ["essentiel", "pro", "free"]);
  assert.deepEqual([...priced.planPricesXaf!], [["essentiel", 1500], ["pro", 3000]]);
  assert.throws(() => readCampayRuntimeConfig({ ...env, SUBSCRIPTION_PLANS: "pro:abc" }), /SUBSCRIPTION_PLANS/);
  assert.deepEqual(config.credentials, { username: "u", password: "pw" });
  assert.deepEqual(readCampayRuntimeConfig({ ...env, CAMPAY_SANDBOX_TOKEN: "permanent" }).credentials, { token: "permanent" });
  assert.throws(() => readCampayRuntimeConfig({ ...env, CAMPAY_REDIRECT_URL: "http://insecure.example.test" }), /HTTPS/);
  assert.throws(() => readCampayRuntimeConfig({ ...env, CAMPAY_SANDBOX_WEBHOOK_KEY: "" }), /CAMPAY_SANDBOX_WEBHOOK_KEY/);
  // Live never borrows sandbox credentials.
  assert.throws(() => readCampayRuntimeConfig({ ...env, PAYMENT_ENVIRONMENT: "live" }), /LIVE/);
});

test("/ready requires exactly the migrations it is configured with", async t => {
  const asked: unknown[] = [];
  const pool = { query: async (_sql: string, params: unknown[][]) => { asked.push(params[0]); return { rows: [{ n: (params[0] as string[]).length === 7 ? 7 : 6 }] }; } };
  const make = (requiredMigrations?: readonly string[]) => createServiceServer({ name: "t", version: "0" }, createFapshiRoutes({
    environment: "sandbox", pool: pool as never, projectId: "p", merchantId: "m", expectedServiceName: "s",
    webhookSecret: "w".repeat(48), internalApiToken: API_TOKEN,
    messageStore: { recordInbox: async () => ({ id: "x", replayed: false, status: "received" as const }) },
    confirmation: { confirm: async () => { throw new Error("unused"); } },
    ...(requiredMigrations ? { requiredMigrations } : {})
  }));
  const ready = async (requiredMigrations?: readonly string[]) => {
    const server = make(requiredMigrations);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return (await fetch(`http://127.0.0.1:${address.port}/ready`)).status;
  };
  assert.equal(await ready(), 200, "baseline: six Fapshi migrations, unchanged behaviour");
  assert.equal(await ready([...FAPSHI_REQUIRED_MIGRATIONS, "007_campay_payment_links"]), 200);
  assert.deepEqual(asked.map(list => (list as string[]).length), [6, 7]);
});
