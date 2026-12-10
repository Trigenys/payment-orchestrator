import { createHash } from "node:crypto";
import type { ProviderEnvironment } from "../providers/capabilities.js";
import type {
  PaymentVerification, ProviderConnector, ProviderOperationContext, ProviderResult
} from "../providers/contracts.js";
import type { Payment } from "../domain/models.js";
import { normalizeCameroonPhone } from "../providers/campay/connector.js";
import type { EntitlementClient } from "./entitlement-client.js";
import type { PaymentLinkRecord, PaymentLinkStore } from "./payment-link-store.js";

/** CamPay payment links are valid 48 h; the stored expiry mirrors the contract. */
export const PAYMENT_LINK_TTL_MS = 48 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const ACCOUNT = /^[A-Za-z0-9_.:-]{1,200}$/;
const PLAN = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_AMOUNT_XAF = 10_000_000;

export interface ServiceReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly replayed?: boolean;
}

export type SettleOutcome =
  | "extended" | "already_extended" | "pending" | "failed"
  | "mismatch" | "unknown_reference" | "retry_later";

export interface PaymentLinkServiceOptions {
  readonly environment: ProviderEnvironment;
  readonly projectId: string;
  readonly merchantId: string;
  readonly store: PaymentLinkStore;
  readonly connector: Pick<ProviderConnector, "createPayment" | "verifyPayment">;
  readonly entitlements: EntitlementClient;
  readonly redirectUrl: string;
  /** Optional allowlist, so a caller cannot invent a plan. The entitlement service re-checks. */
  readonly allowedPlans?: ReadonlySet<string>;
  /** Monthly price per plan: when set for a plan, amount_xaf is optional and defaults to price * months; if given it must match. */
  readonly planPricesXaf?: ReadonlyMap<string, number>;
  readonly now?: () => Date;
  readonly log?: (event: Record<string, unknown>) => void;
}

export const maskPhone = (value: string | undefined): string | undefined => {
  const digits = value?.replace(/\D/g, "");
  return digits && digits.length >= 8 ? `+${digits.slice(0, 4)}••••${digits.slice(-2)}` : undefined;
};

function fingerprint(accountId: string, plan: string, months: number, amountXaf: number): string {
  return createHash("sha256")
    .update(JSON.stringify({ accountId, plan, months, amountXaf }))
    .digest("hex");
}

function publicView(record: PaymentLinkRecord) {
  return {
    request_id: record.requestId,
    reference: record.reference,
    link_url: record.linkUrl,
    amount_xaf: record.amountXaf,
    expires_at: record.expiresAt,
    status: record.status
  };
}

function error(status: number, code: string, message: string): ServiceReply {
  return { status, body: { error: { code, message } } };
}

export class PaymentLinkService {
  private readonly now: () => Date;
  private readonly context: ProviderOperationContext;

  constructor(private readonly options: PaymentLinkServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.context = {
      projectId: options.projectId, environment: options.environment,
      country: "CM", currency: "XAF"
    };
  }

  private log(event: Record<string, unknown>): void {
    this.options.log?.(event);
  }

  /** POST /v1/payment-links. Idempotent on request_id; never extends anything. */
  async create(input: Record<string, unknown>): Promise<ServiceReply> {
    const requestId = input.request_id;
    const accountId = input.account_id;
    const plan = input.plan;
    const months = input.months;
    if (typeof requestId !== "string" || !ID.test(requestId)) {
      return error(400, "invalid_request_id", "request_id must match [A-Za-z0-9_.:-]{1,100}.");
    }
    if (typeof accountId !== "string" || !ACCOUNT.test(accountId)) {
      return error(400, "invalid_account_id", "account_id is missing or malformed.");
    }
    if (typeof plan !== "string" || !PLAN.test(plan)) {
      return error(400, "invalid_plan", "plan is missing or malformed.");
    }
    if (this.options.allowedPlans && !this.options.allowedPlans.has(plan)) {
      return error(422, "unknown_plan", "plan is not offered.");
    }
    if (typeof months !== "number" || !Number.isInteger(months) || months < 1 || months > 24) {
      return error(400, "invalid_months", "months must be an integer between 1 and 24.");
    }
    // A priced plan owns its amount: omitted amount_xaf is computed, a given one must match.
    const monthlyPrice = this.options.planPricesXaf?.get(plan);
    const amount = input.amount_xaf === undefined && monthlyPrice !== undefined
      ? monthlyPrice * months
      : input.amount_xaf;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1 || amount > MAX_AMOUNT_XAF) {
      return error(400, "invalid_amount", "amount_xaf must be a positive integer number of XAF.");
    }
    if (monthlyPrice !== undefined && amount !== monthlyPrice * months) {
      return error(422, "amount_mismatch", "amount_xaf does not match the plan price for this number of months.");
    }
    let phone: string | undefined;
    if (input.phone !== undefined) {
      phone = typeof input.phone === "string" ? normalizeCameroonPhone(input.phone) : undefined;
      if (!phone) return error(400, "invalid_phone", "phone must be a Cameroonian number.");
    }

    const now = this.now();
    const expiresAt = new Date(now.getTime() + PAYMENT_LINK_TTL_MS).toISOString();
    const print = fingerprint(accountId, plan, months, amount);
    const { record, created } = await this.options.store.begin({
      requestId, accountId, plan, months, amountXaf: amount, fingerprint: print,
      phoneHint: maskPhone(phone), expiresAt
    });

    if (!created) {
      if (record.fingerprint !== print) {
        return error(409, "request_id_conflict", "request_id was already used with different parameters.");
      }
      if (record.status === "creation_failed") {
        if (!await this.options.store.restart(requestId, expiresAt)) {
          return error(409, "creation_in_progress", "Link creation is already in progress.");
        }
      } else if (record.linkUrl) {
        return { status: 200, body: publicView(record), replayed: true };
      } else {
        // Creating, or the outcome of an earlier attempt is unknown: never create a second link.
        return error(409, "creation_in_progress", "Link creation is in progress or its outcome is unknown; use a new request_id if it persists.");
      }
    }

    let result: ProviderResult<Payment>;
    try {
      result = await this.options.connector.createPayment({
        projectId: this.options.projectId,
        merchantId: this.options.merchantId,
        externalReference: requestId,
        amount: { amountMinor: amount, currency: "XAF" },
        channel: "mobile_money",
        // The contract requires an email; CamPay does not use one.
        customer: { email: "", ...(phone ? { phone } : {}) },
        redirectUrl: this.options.redirectUrl
      }, this.context);
    } catch {
      result = { ok: false, error: { code: "unknown", provider: "campay", message: "unexpected", retryable: false } };
    }

    if (!result.ok) {
      const definitive = result.error.code === "invalid_request" ||
        result.error.code === "provider_rejected" ||
        result.error.code === "authentication_failed" ||
        result.error.code === "capability_unsupported";
      await this.options.store.fail(requestId, result.error.code, definitive);
      this.log({ event: "payment_link.create_failed", requestId, code: result.error.code, phone: maskPhone(phone) });
      return definitive
        ? error(502, "provider_rejected", "The payment provider refused the request.")
        : error(502, "provider_unavailable", "The payment provider outcome is unknown; retry later.");
    }

    const checkoutUrl = String(result.value.providerMetadata?.checkoutUrl ?? "");
    await this.options.store.complete(requestId, result.value.providerReference ?? "", checkoutUrl);
    const stored = await this.options.store.byRequestId(requestId);
    this.log({ event: "payment_link.created", requestId, reference: result.value.providerReference, phone: maskPhone(phone) });
    return { status: 201, body: publicView(stored ?? { ...record, linkUrl: checkoutUrl, reference: result.value.providerReference, status: "pending" }) };
  }

  /**
   * Reads CamPay (the only source of truth), then applies the subscription
   * effect at most once logically: a confirmed SUCCESSFUL matching the intent
   * triggers the idempotent entitlement extension. Webhooks and "j'ai payé"
   * both land here; neither carries any authority by itself.
   */
  async settle(reference: string): Promise<{ outcome: SettleOutcome; record?: PaymentLinkRecord }> {
    const store = this.options.store;
    let record = await store.byReference(reference);

    const verified = await this.options.connector.verifyPayment({ externalReference: reference }, this.context);
    if (!verified.ok) {
      this.log({ event: "payment_link.verify_failed", reference, code: verified.error.code });
      return { outcome: verified.error.retryable || verified.error.code === "network_error" ? "retry_later" : "unknown_reference", record };
    }
    const proof: PaymentVerification = verified.value;

    if (!record) {
      // A callback can beat the creation response. Adopt it only if CamPay itself
      // tells us the external reference of a row still waiting for its link.
      const candidate = await store.byRequestId(proof.externalReference);
      if (candidate && !candidate.reference && candidate.status === "creating" &&
          await store.adoptReference(candidate.requestId, reference)) {
        record = await store.byReference(reference);
      }
    }
    if (!record) return { outcome: "unknown_reference" };

    if (proof.externalReference !== record.requestId ||
        proof.amount.amountMinor !== record.amountXaf ||
        proof.amount.currency !== "XAF") {
      await store.noteError(reference, "mismatch");
      this.log({ event: "payment_link.mismatch", reference });
      return { outcome: "mismatch", record };
    }

    const at = this.now().toISOString();
    if (proof.status === "failed") {
      await store.recordCheck(reference, "failed", String(proof.providerMetadata?.providerStatus ?? "FAILED"), at);
      return { outcome: "failed", record: await store.byReference(reference) };
    }
    if (proof.status !== "succeeded") {
      await store.recordCheck(reference, "pending", String(proof.providerMetadata?.providerStatus ?? "PENDING"), at);
      return { outcome: "pending", record: await store.byReference(reference) };
    }

    await store.recordCheck(reference, "paid", "SUCCESSFUL", at);
    // The entitlement service is idempotent on payment_ref: always call, even if
    // we already believe it applied, so a lost acknowledgement self-heals.
    const extended = await this.options.entitlements.extend({
      accountId: record.accountId, requestId: record.requestId,
      paymentRef: reference, months: record.months, plan: record.plan
    });
    if (!extended.ok) {
      await store.noteError(reference, extended.code);
      this.log({ event: "payment_link.extend_failed", reference, code: extended.code, retryable: extended.retryable });
      return { outcome: "retry_later", record: await store.byReference(reference) };
    }
    const already = Boolean(record.extensionAppliedAt);
    await store.markExtended(reference, at);
    this.log({ event: "payment_link.extended", reference, replay: already });
    return { outcome: already ? "already_extended" : "extended", record: await store.byReference(reference) };
  }

  /** GET /v1/payments/{reference}: refreshes the status; may settle, never trusts the caller. */
  async status(reference: string): Promise<ServiceReply> {
    const { outcome, record } = await this.settle(reference);
    if (outcome === "unknown_reference") return error(404, "unknown_reference", "Unknown payment reference.");
    if (outcome === "retry_later") {
      return { status: 503, body: { error: { code: "temporarily_unavailable", message: "Status could not be confirmed; retry shortly." }, ...(record ? { reference } : {}) } };
    }
    if (outcome === "mismatch") return error(409, "payment_mismatch", "Payment does not match the original request.");
    return {
      status: 200,
      body: {
        reference,
        status: record?.status ?? "pending",
        request_id: record?.requestId,
        extension_applied: Boolean(record?.extensionAppliedAt),
        expires_at: record?.expiresAt
      }
    };
  }
}
