import type { ProviderHttpClient } from "../providers/http.js";

export interface ExtendRequest {
  readonly accountId: string;
  readonly requestId: string;
  /** The PSP transaction reference: the entitlement idempotency key for the payment. */
  readonly paymentRef: string;
  readonly months: number;
  readonly plan: string;
}

export type ExtendOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryable: boolean; readonly code: string };

export interface EntitlementClient {
  extend(request: ExtendRequest): Promise<ExtendOutcome>;
}

export interface HttpEntitlementClientOptions {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly httpClient: ProviderHttpClient;
  readonly timeoutMs?: number;
}

/**
 * Calls POST {base}/v1/entitlements/{account}/extend. Replays are safe because the
 * entitlement service is idempotent on payment_ref, so every failure that is not
 * a definitive rejection may be retried by the next webhook or status read.
 */
export class HttpEntitlementClient implements EntitlementClient {
  private readonly baseUrl: string;

  constructor(private readonly options: HttpEntitlementClientOptions) {
    const url = new URL(options.baseUrl);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !local) throw new Error("Entitlement URL must use HTTPS.");
    if (options.serviceToken.length < 32) throw new Error("Entitlement service token must be 32+ characters.");
    this.baseUrl = url.toString().replace(/\/+$/, "");
  }

  async extend(request: ExtendRequest): Promise<ExtendOutcome> {
    let response;
    try {
      response = await this.options.httpClient.request({
        method: "POST",
        url: `${this.baseUrl}/v1/entitlements/${encodeURIComponent(request.accountId)}/extend`,
        headers: {
          authorization: `Bearer ${this.options.serviceToken}`,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: {
          request_id: request.requestId,
          payment_ref: request.paymentRef,
          months: request.months,
          plan: request.plan
        },
        timeoutMs: this.options.timeoutMs ?? 8000
      });
    } catch {
      return { ok: false, retryable: true, code: "network_error" };
    }
    if (response.status === 200 || response.status === 201) {
      // The body, when present, is not trusted for any decision.
      return { ok: true };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, retryable: false, code: "entitlement_auth" };
    }
    if (response.status === 404) return { ok: false, retryable: false, code: "unknown_account" };
    if (response.status === 409) return { ok: false, retryable: false, code: "entitlement_conflict" };
    if (response.status === 400 || response.status === 422) {
      return { ok: false, retryable: false, code: "entitlement_rejected" };
    }
    return { ok: false, retryable: true, code: `entitlement_http_${response.status}` };
  }
}
