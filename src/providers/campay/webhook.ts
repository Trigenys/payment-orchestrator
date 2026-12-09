import { createHmac, timingSafeEqual } from "node:crypto";

export type CampayWebhookParams = Readonly<Record<string, string>>;

export type CampayWebhookVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "missing" | "malformed" | "algorithm" | "signature" | "expired" | "claims" };

function decodeSegment(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error("non-canonical");
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

/**
 * CamPay signs the callback with a JWT (HS256) keyed by the application's webhook
 * key. The exact claims are not documented, so this check proves origin only:
 * the caller MUST still re-read the transaction from the CamPay API and use only
 * that answer. When the token carries claims that overlap the callback
 * parameters, they must agree.
 */
export function verifyCampayWebhookSignature(
  signature: string | undefined,
  webhookKey: string,
  params: CampayWebhookParams,
  nowSeconds: number
): CampayWebhookVerdict {
  if (!signature) return { ok: false, reason: "missing" };
  const parts = signature.split(".");
  if (parts.length !== 3 || parts.some(part => !part)) return { ok: false, reason: "malformed" };
  let header: unknown;
  let payload: unknown;
  try {
    header = decodeSegment(parts[0]!);
    payload = decodeSegment(parts[1]!);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!header || typeof header !== "object" || (header as Record<string, unknown>).alg !== "HS256" ||
      "crit" in (header as Record<string, unknown>)) {
    return { ok: false, reason: "algorithm" };
  }
  const expected = createHmac("sha256", webhookKey).update(`${parts[0]}.${parts[1]}`).digest();
  let actual: Buffer;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(parts[2]!)) throw new Error("non-canonical");
    actual = Buffer.from(parts[2]!, "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, reason: "signature" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "malformed" };
  }
  const claims = payload as Record<string, unknown>;
  if (typeof claims.exp === "number" && claims.exp <= nowSeconds) return { ok: false, reason: "expired" };
  if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + 60) return { ok: false, reason: "claims" };
  if (typeof claims.iat === "number" && claims.iat > nowSeconds + 60) return { ok: false, reason: "claims" };
  for (const key of ["reference", "external_reference", "status", "amount", "currency"]) {
    const claim = claims[key];
    if (claim !== undefined && String(claim) !== params[key]) return { ok: false, reason: "claims" };
  }
  return { ok: true };
}
