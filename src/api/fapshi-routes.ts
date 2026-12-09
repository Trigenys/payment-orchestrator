import type { ProviderEnvironment } from "../providers/capabilities.js";
import { parseFapshiEnvironment } from "../providers/fapshi/environment.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import type { FapshiConfirmation } from "../storage/postgres/fapshi-confirmation.js";
import type { PostgresMessageStore } from "../storage/postgres/durable-messages.js";
import { reserveFapshiStatusRead } from "./fapshi-status-budget.js";
import { BodyTooLargeError, digest, hasExactlyOneHeader, json, readJson, secretEquals } from "./http-helpers.js";


export const FAPSHI_REQUIRED_MIGRATIONS = [
  "001_payment_core",
  "002_financial_persistence",
  "003_message_delivery",
  "004_fapshi_verify_budget",
  "005_inbox_worker",
  "006_fapshi_environments"
] as const;

export interface FapshiApiOptions {
  readonly environment: ProviderEnvironment;
  readonly pool: Pool;
  readonly projectId: string;
  readonly merchantId: string;
  readonly expectedServiceName: string;
  readonly webhookSecret: string;
  readonly internalApiToken: string;
  readonly messageStore: Pick<PostgresMessageStore, "recordInbox">;
  readonly confirmation: Pick<FapshiConfirmation, "confirm">;
  /** Defaults to PostgreSQL-backed reservation. Injectable in route tests. */
  readonly reserveStatusRead?: (providerReference: string) => Promise<boolean>;
  /** Migrations that must be applied for /ready. Defaults to the Fapshi baseline. */
  readonly requiredMigrations?: readonly string[];
}


/**
 * Registered only when the explicitly selected runtime environment is configured.
 * Webhook requests are authenticated, validated and persisted, NOT promoted to
 * a successful collection. Verification is an independent authenticated action.
 */
export function createFapshiRoutes(options: FapshiApiOptions) {
  const environment = parseFapshiEnvironment(options.environment);
  const webhookPath = `/v1/webhooks/fapshi/${environment}`;
  const paymentPath = new RegExp(`^/v1/${environment}/payments/([A-Za-z0-9_:-]{1,160})(/confirm)?$`);
  if (options.webhookSecret.length < 32 || options.internalApiToken.length < 32 ||
      !options.expectedServiceName.trim() || !options.projectId || !options.merchantId) {
    throw new Error("Fapshi API requires explicit identity and 32+ byte secrets.");
  }
  const required = [...new Set(options.requiredMigrations ?? FAPSHI_REQUIRED_MIGRATIONS)];
  const reserve = options.reserveStatusRead ??
    ((transId: string) => reserveFapshiStatusRead(options.pool, transId, environment));

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    if (request.url === "/ready") {
      if (request.method !== "GET") {
        json(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      try {
        const check = await options.pool.query<{ n: number }>(
          `SELECT COUNT(DISTINCT version)::int AS n FROM schema_migrations
           WHERE version = ANY($1::text[])`,
          [required]
        );
        json(response, check.rows[0]?.n === required.length ? 200 : 503, {
          status: check.rows[0]?.n === required.length ? "ready" : "unavailable"
        });
      } catch {
        json(response, 503, { status: "unavailable" });
      }
      return true;
    }

    if (request.url === webhookPath) {
      if (request.method !== "POST") {
        json(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      if (!hasExactlyOneHeader(request, "x-wh-secret") ||
          !secretEquals(request.headers["x-wh-secret"], options.webhookSecret)) {
        json(response, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] ?? "")) {
        json(response, 415, { error: "UNSUPPORTED_MEDIA_TYPE" });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(request);
      } catch (error) {
        json(response, error instanceof BodyTooLargeError ? 413 : 400, {
          error: error instanceof BodyTooLargeError ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON"
        });
        return true;
      }
      const transId = body.transId;
      const status = body.status;
      const service = body.serviceName;
      const transType = body.transType;
      if (typeof transId !== "string" ||
          !/^[A-Za-z0-9_-]{1,160}$/.test(transId) ||
          !["SUCCESSFUL", "FAILED", "EXPIRED"].includes(status as string) ||
          transType !== "Collection" ||
          service !== options.expectedServiceName) {
        json(response, 422, { error: "UNSUPPORTED_FAPSHI_EVENT" });
        return true;
      }
      const externalId = typeof body.externalId === "string" &&
        /^[A-Za-z0-9_-]{1,100}$/.test(body.externalId)
        ? body.externalId : undefined;
      const amount = Number.isSafeInteger(body.amount) && (body.amount as number) >= 0
        ? body.amount as number : undefined;
      const revenue = Number.isSafeInteger(body.revenue) && (body.revenue as number) >= 0
        ? body.revenue as number : undefined;
      const financialTransId = typeof body.financialTransId === "string" &&
        /^[A-Za-z0-9_-]{1,160}$/.test(body.financialTransId)
        ? body.financialTransId : undefined;
      const normalized = {
        transId, status: status as string, transType: "Collection",
        serviceName: options.expectedServiceName,
        ...(externalId ? { externalId } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(revenue !== undefined ? { revenue } : {}),
        ...(financialTransId ? { financialTransId } : {})
      };
      const eventFingerprint = digest(JSON.stringify({
        transId, status, financialTransId: financialTransId ?? null
      }));
      try {
        const receipt = await options.messageStore.recordInbox({
          provider: "fapshi", environment,
          providerReference: transId, eventFingerprint,
          payloadDigest: digest(JSON.stringify(normalized)),
          payload: normalized
        });
        json(response, 200, {
          status: "received", replayed: receipt.replayed
        });
      } catch {
        // Never ACK an event that failed durable storage, especially because
        // Fapshi documents only one webhook attempt per event.
        json(response, 503, { error: "INBOX_UNAVAILABLE" });
      }
      return true;
    }

    const match = paymentPath.exec(request.url ?? "");
    if (!match) return false;
    const paymentId = match[1]!;
    const isConfirm = match[2] === "/confirm";
    if (request.method !== (isConfirm ? "POST" : "GET")) {
      json(response, 405, { error: "METHOD_NOT_ALLOWED" });
      return true;
    }
    if (!hasExactlyOneHeader(request, "authorization") ||
        !secretEquals(request.headers.authorization, `Bearer ${options.internalApiToken}`)) {
      json(response, 401, { error: "UNAUTHORIZED" });
      return true;
    }
    try {
      const found = await options.pool.query<{
        payload: {
          provider?: string;
          providerEnvironment?: string;
          providerReference?: string;
          status: string;
          amount: { amountMinor: number; currency: string };
        };
      }>(
        `SELECT payload FROM payment_intents
         WHERE id=$1 AND project_id=$2 AND merchant_id=$3`,
        [paymentId, options.projectId, options.merchantId]
      );
      const payment = found.rows[0]?.payload;
      if (!payment || payment.provider !== "fapshi" ||
          payment.providerEnvironment !== environment || !payment.providerReference) {
        json(response, 404, { error: "NOT_FOUND" });
        return true;
      }
      if (!isConfirm) {
        json(response, 200, {
          id: paymentId, status: payment.status,
          amountMinor: payment.amount.amountMinor,
          currency: payment.amount.currency
        });
        return true;
      }
      // No POST body is accepted; this endpoint cannot change the expected
      // amount, project, merchant, provider reference or order identity.
      if (request.headers["transfer-encoding"] || Number(request.headers["content-length"] ?? "0") > 0) {
        json(response, 400, { error: "BODY_NOT_ALLOWED" });
        return true;
      }
      if (!await reserve(payment.providerReference)) {
        json(response, 429, { error: "VERIFICATION_BUDGET_EXHAUSTED" });
        return true;
      }
      const result = await options.confirmation.confirm(paymentId);
      json(response, 200, {
        paymentId: result.paymentId,
        confirmed: true,
        replayed: result.replayed
      });
    } catch {
      // No database exception, PSP request, token or PII is echoed to clients.
      json(response, 503, { error: "VERIFICATION_UNAVAILABLE" });
    }
    return true;
  };
}
