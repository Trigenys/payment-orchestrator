import type { ProviderEnvironment } from "../capabilities.js";
import type { ProviderHttpClient } from "../http.js";
import { campayBaseUrl, parseCampayEnvironment } from "./environment.js";
import type {
  CampayCredentials,
  CampayPaymentLinkResponse,
  CampayTokenResponse,
  CampayTransactionResponse
} from "./types.js";

export interface CampayHostedClientOptions {
  /** Defaults to sandbox; live must be explicit. */
  readonly environment?: ProviderEnvironment;
  readonly httpClient: ProviderHttpClient;
  readonly getCredentials: () => Promise<CampayCredentials>;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
}

const DEFAULT_TOKEN_TTL_SECONDS = 300;

export class CampayHostedClient {
  readonly environment: ProviderEnvironment;
  private readonly baseUrl: string;
  private cached?: { token: string; expiresAtMs: number };

  constructor(private readonly options: CampayHostedClientOptions) {
    this.environment = parseCampayEnvironment(options.environment ?? "sandbox");
    this.baseUrl = campayBaseUrl(this.environment);
  }

  private now(): number {
    return (this.options.nowMs ?? Date.now)();
  }

  private async accessToken(forceRefresh: boolean): Promise<string> {
    const credentials = await this.options.getCredentials();
    if ("token" in credentials) {
      if (!credentials.token) throw new Error("Missing CamPay credentials for the configured environment.");
      return credentials.token;
    }
    if (!credentials.username || !credentials.password) {
      throw new Error("Missing CamPay credentials for the configured environment.");
    }
    if (!forceRefresh && this.cached && this.cached.expiresAtMs > this.now()) {
      return this.cached.token;
    }
    const response = await this.options.httpClient.request<CampayTokenResponse>({
      method: "POST",
      url: `${this.baseUrl}/api/token/`,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: { username: credentials.username, password: credentials.password },
      timeoutMs: this.options.timeoutMs ?? 10_000
    });
    const token = response.body?.token;
    if (response.status < 200 || response.status >= 300 || typeof token !== "string" || !token) {
      // Never include the body: it may echo credentials.
      throw new Error("CamPay token request was refused.");
    }
    const ttl = Number.isFinite(response.body.expires_in) && (response.body.expires_in as number) > 0
      ? (response.body.expires_in as number) : DEFAULT_TOKEN_TTL_SECONDS;
    const safetySeconds = ttl >= 120 ? 60 : ttl / 2;
    this.cached = { token, expiresAtMs: this.now() + (ttl - safetySeconds) * 1000 };
    return token;
  }

  /** A 401 means the request was not processed, so one retry with a new token is safe. */
  private async authorized<T>(
    send: (headers: Readonly<Record<string, string>>) => ReturnType<ProviderHttpClient["request"]>
  ) {
    const call = async (force: boolean) => send({
      Authorization: `Token ${await this.accessToken(force)}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    }) as Promise<{ status: number; body: T }>;
    const first = await call(false);
    if (first.status !== 401) return first;
    this.cached = undefined;
    return call(true);
  }

  async createPaymentLink(payload: {
    amount: number;
    currency: "XAF";
    description: string;
    externalReference: string;
    redirectUrl: string;
    from?: string;
  }) {
    return this.authorized<CampayPaymentLinkResponse>(async headers =>
      this.options.httpClient.request({
        method: "POST",
        url: `${this.baseUrl}/api/get_payment_link/`,
        headers,
        body: {
          // CamPay expects the amount as text, in whole XAF.
          amount: String(payload.amount),
          currency: payload.currency,
          description: payload.description,
          external_reference: payload.externalReference,
          redirect_url: payload.redirectUrl,
          ...(payload.from ? { from: payload.from } : {})
        },
        timeoutMs: this.options.timeoutMs ?? 10_000
      })
    );
  }

  async getTransaction(reference: string) {
    return this.authorized<CampayTransactionResponse>(async headers =>
      this.options.httpClient.request({
        method: "GET",
        url: `${this.baseUrl}/api/transaction/${encodeURIComponent(reference)}/`,
        headers,
        timeoutMs: this.options.timeoutMs ?? 10_000
      })
    );
  }
}
