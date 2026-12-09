import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProviderEnvironment } from "../providers/capabilities.js";
import { verifyCampayWebhookSignature } from "../providers/campay/webhook.js";
import type { PostgresMessageStore } from "../storage/postgres/durable-messages.js";
import type { PaymentLinkService } from "../subscription/payment-links.js";
import {
  BodyTooLargeError, digest, hasExactlyOneHeader, json, readJson, secretEquals
} from "./http-helpers.js";

export interface CampayApiOptions {
  readonly environment: ProviderEnvironment;
  readonly service: Pick<PaymentLinkService, "create" | "settle" | "status">;
  /** Key CamPay signs callbacks with (APP KEYS > webhook key). */
  readonly webhookKey: string;
  readonly internalApiToken: string;
  readonly messageStore: Pick<PostgresMessageStore, "recordInbox">;
  readonly nowSeconds?: () => number;
  readonly log?: (event: Record<string, unknown>) => void;
}

const REFERENCE = /^[A-Za-z0-9_.:-]{1,160}$/;
const PARAM_NAMES = [
  "status", "reference", "amount", "currency", "operator", "code",
  "operator_reference", "signature", "external_reference"
] as const;

function stringParams(source: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PARAM_NAMES) {
    const value = source[name];
    if (typeof value === "string" || typeof value === "number") out[name] = String(value);
  }
  return out;
}

/**
 * Subscription payment surface. A callback is only a hint: it must carry a valid
 * signature, and the transaction is always re-read from CamPay before any effect.
 * Callback query strings carry the signature and are never logged.
 */
export function createCampayRoutes(options: CampayApiOptions) {
  if (options.webhookKey.length < 16 || options.internalApiToken.length < 32) {
    throw new Error("CamPay API requires a 16+ byte webhook key and a 32+ byte internal token.");
  }
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const log = options.log ?? (() => undefined);

  const authorized = (request: IncomingMessage): boolean =>
    hasExactlyOneHeader(request, "authorization") &&
    secretEquals(
      /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1],
      options.internalApiToken
    );

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? "/", "http://internal.invalid");

    if (url.pathname === "/webhooks/campay") {
      if (request.method !== "GET" && request.method !== "POST") {
        json(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      let raw: Record<string, unknown> = Object.fromEntries(url.searchParams);
      if (request.method === "POST") {
        const type = request.headers["content-type"] ?? "";
        try {
          if (/^application\/json(?:\s*;|\s*$)/i.test(type)) {
            raw = { ...raw, ...await readJson(request) };
          } else {
            request.resume();
          }
        } catch (error) {
          json(response, error instanceof BodyTooLargeError ? 413 : 400, {
            error: error instanceof BodyTooLargeError ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON"
          });
          return true;
        }
      }
      const params = stringParams(raw);
      // Two accepted proofs: the signed token, or the "Authorization: Token <key>" header
      // used by the Xeption callback handler. Either way the transaction is re-read from CamPay.
      const headerKey = /^Token (.+)$/i.exec(request.headers.authorization ?? "")?.[1]?.trim();
      const keyProof = hasExactlyOneHeader(request, "authorization") && secretEquals(headerKey, options.webhookKey);
      const verdict = keyProof
        ? { ok: true as const }
        : verifyCampayWebhookSignature(params.signature, options.webhookKey, params, nowSeconds());
      if (!verdict.ok) {
        log({ event: "campay.webhook.rejected", reason: verdict.reason });
        json(response, 401, { error: "UNAUTHORIZED" });
        return true;
      }
      const reference = params.reference;
      if (!reference || !REFERENCE.test(reference)) {
        json(response, 400, { error: "INVALID_REFERENCE" });
        return true;
      }

      // Audit/dedup record only. It never decides the outcome and never blocks a
      // retry: settlement is idempotent downstream, so a replay safely heals a
      // callback whose entitlement call failed earlier.
      let replayed = false;
      try {
        const normalized = {
          reference, status: params.status ?? "", amount: params.amount ?? "",
          currency: params.currency ?? "", external_reference: params.external_reference ?? ""
        };
        const receipt = await options.messageStore.recordInbox({
          provider: "campay", environment: options.environment,
          providerReference: reference,
          eventFingerprint: digest(`${reference}|${normalized.status}`),
          payloadDigest: digest(JSON.stringify(normalized)),
          payload: normalized
        });
        replayed = receipt.replayed;
      } catch {
        log({ event: "campay.webhook.inbox_unavailable", reference });
      }

      const { outcome } = await options.service.settle(reference);
      log({ event: "campay.webhook.processed", reference, outcome, replayed });
      if (outcome === "retry_later") {
        json(response, 503, { error: "TEMPORARILY_UNAVAILABLE" });
      } else if (outcome === "unknown_reference") {
        json(response, 404, { error: "UNKNOWN_REFERENCE" });
      } else {
        json(response, 200, { status: outcome === "mismatch" ? "ignored" : "received", replayed });
      }
      return true;
    }

    if (url.pathname === "/v1/payment-links") {
      if (request.method !== "POST") {
        json(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      if (!authorized(request)) {
        json(response, 401, { error: { code: "unauthorized", message: "Missing or invalid credentials." } });
        return true;
      }
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] ?? "")) {
        json(response, 415, { error: { code: "unsupported_media_type", message: "Use application/json." } });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(request);
      } catch (error) {
        const tooLarge = error instanceof BodyTooLargeError;
        json(response, tooLarge ? 413 : 400, {
          error: { code: tooLarge ? "payload_too_large" : "invalid_json", message: "Invalid request body." }
        });
        return true;
      }
      try {
        const reply = await options.service.create(body);
        json(response, reply.status, reply.body, reply.replayed ? { "idempotent-replay": "true" } : {});
      } catch {
        json(response, 503, { error: { code: "temporarily_unavailable", message: "Retry shortly." } });
      }
      return true;
    }

    const match = /^\/v1\/payments\/([A-Za-z0-9_.:-]{1,160})$/.exec(url.pathname);
    if (match) {
      if (request.method !== "GET") {
        json(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return true;
      }
      if (!authorized(request)) {
        json(response, 401, { error: { code: "unauthorized", message: "Missing or invalid credentials." } });
        return true;
      }
      try {
        const reply = await options.service.status(match[1]!);
        json(response, reply.status, reply.body);
      } catch {
        json(response, 503, { error: { code: "temporarily_unavailable", message: "Retry shortly." } });
      }
      return true;
    }
    return false;
  };
}
