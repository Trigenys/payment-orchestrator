import { randomUUID } from "node:crypto";
import type { Payment, ProviderAccount, Refund, Settlement } from "../../domain/models.js";
import {
  gateCapabilities,
  requiredCapabilitiesForPayment,
  type CreatePaymentInput,
  type CreateProviderAccountInput,
  type CreatePayoutInput,
  type CreateRefundInput,
  type GetSettlementInput,
  type PaymentVerification,
  type Payout,
  type ProviderConnector,
  type ProviderOperationContext,
  type ProviderResult,
  type VerifyPaymentInput
} from "../contracts.js";
import { campayHostedCapabilityProfile } from "./capabilities.js";
import { CampayHostedClient } from "./client.js";
import { mapCampayStatus } from "./status.js";

export interface CampayHostedConnectorOptions {
  readonly client: CampayHostedClient;
  /** Bound service owner. A payment must not switch merchant/project. */
  readonly projectId: string;
  readonly merchantId: string;
  readonly providerAccountId?: string;
  readonly description?: string;
  readonly now?: () => string;
  readonly newId?: () => string;
}

function failure(
  code: "invalid_request" | "provider_rejected" | "authentication_failed" |
    "rate_limited" | "network_error" | "unknown",
  message: string,
  retryable = false,
  details?: Readonly<Record<string, unknown>>
): ProviderResult<never> {
  return { ok: false, error: { code, provider: "campay", message, retryable, details } };
}

const safeReference = (value: string) => /^[A-Za-z0-9_.:-]{1,100}$/.test(value);
const safeProviderReference = (value: string) => /^[A-Za-z0-9_.:-]{1,160}$/.test(value);

function safeHostedLink(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "campay.net" || url.hostname.endsWith(".campay.net"));
  } catch {
    return false;
  }
}

/** Whole XAF only. CamPay returns numbers or text such as "100" or "100.0". */
export function parseWholeXaf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : undefined;
  if (typeof value === "string" && /^\d{1,12}(\.0+)?$/.test(value)) return Number.parseInt(value, 10);
  return undefined;
}

/** CamPay wants 237XXXXXXXXX (no +). Returns undefined when not a Cameroonian number. */
export function normalizeCameroonPhone(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const digits = value.replace(/[\s.-]/g, "").replace(/^\+/, "");
  // Local mobile format (6XXXXXXXX) is accepted and canonicalised.
  const full = /^6[0-9]{8}$/.test(digits) ? `237${digits}` : digits;
  return /^237[0-9]{9}$/.test(full) ? full : undefined;
}

export class CampayHostedConnector implements ProviderConnector {
  readonly provider = "campay";
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(private readonly options: CampayHostedConnectorOptions) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? randomUUID;
  }

  getCapabilityProfile() {
    return {
      ...campayHostedCapabilityProfile,
      rules: campayHostedCapabilityProfile.rules.map(rule => ({
        ...rule, environments: [this.environment]
      }))
    };
  }

  get environment() {
    return this.options.client.environment;
  }

  async createProviderAccount(
    _input: CreateProviderAccountInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<ProviderAccount>> {
    const gate = gateCapabilities(this.getCapabilityProfile(), ["marketplace_accounts"], context);
    if (!gate.ok) return gate;
    return failure("provider_rejected", "CamPay marketplace accounts are not implemented.");
  }

  async createPayment(
    input: CreatePaymentInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<Payment>> {
    const gate = gateCapabilities(
      this.getCapabilityProfile(), requiredCapabilitiesForPayment(input), context
    );
    if (!gate.ok) return gate;

    if (
      input.projectId !== this.options.projectId ||
      context.projectId !== this.options.projectId ||
      input.merchantId !== this.options.merchantId ||
      (input.providerAccountId !== undefined &&
        input.providerAccountId !== this.options.providerAccountId)
    ) {
      return failure("invalid_request", "Payment identity is not authorized for this CamPay service.");
    }
    if (input.channel !== "mobile_money" || input.allocations?.length) {
      return failure("invalid_request", "CamPay pilot supports hosted mobile-money collection only.");
    }
    if (
      input.amount.currency.toUpperCase() !== "XAF" ||
      !Number.isSafeInteger(input.amount.amountMinor) ||
      input.amount.amountMinor < 1
    ) {
      return failure("invalid_request", "CamPay amount must be a positive integer of XAF.");
    }
    if (!safeReference(input.externalReference)) {
      return failure("invalid_request", "CamPay external reference must contain 1-100 ASCII letters, digits, dots, colons, hyphens or underscores.");
    }
    if (!/^https:\/\//i.test(input.redirectUrl)) {
      return failure("invalid_request", "Redirect URL must use HTTPS.");
    }
    let phone: string | undefined;
    if (input.customer.phone) {
      phone = normalizeCameroonPhone(input.customer.phone);
      if (!phone) return failure("invalid_request", "Customer phone must be a Cameroonian number (237XXXXXXXXX).");
    }

    let response;
    try {
      response = await this.options.client.createPaymentLink({
        amount: input.amount.amountMinor,
        currency: "XAF",
        description: this.options.description ?? "Subscription",
        externalReference: input.externalReference,
        redirectUrl: input.redirectUrl,
        ...(phone ? { from: phone } : {})
      });
    } catch {
      // The PSP may have accepted a POST before the connection failed.
      return failure("unknown", "CamPay link creation outcome is ambiguous; do not retry automatically.");
    }

    if (response.status === 401 || response.status === 403) {
      return failure("authentication_failed", "CamPay rejected the configured credentials.");
    }
    if (response.status === 429 || response.status === 408) {
      return failure("rate_limited", "CamPay is rate limiting or timing out; outcome must be reconciled.", false);
    }
    if (response.status >= 500 || response.status === 409) {
      return failure("unknown", "CamPay link creation outcome is ambiguous; do not retry automatically.");
    }
    if (response.status < 200 || response.status >= 300) {
      return failure("provider_rejected", "CamPay rejected the payment link request.", false, {
        httpStatus: response.status
      });
    }

    const body = response.body;
    if (
      !body ||
      typeof body.reference !== "string" || !safeProviderReference(body.reference) ||
      typeof body.link !== "string" || !safeHostedLink(body.link)
    ) {
      return failure("unknown", "CamPay accepted the request but returned an unusable link. Reconcile; do not retry.");
    }

    const createdAt = this.now();
    return {
      ok: true,
      value: {
        id: this.newId(),
        projectId: input.projectId,
        merchantId: input.merchantId,
        providerAccountId: input.providerAccountId,
        externalReference: input.externalReference,
        providerReference: body.reference,
        provider: this.provider,
        providerEnvironment: context.environment,
        amount: input.amount,
        status: "pending",
        version: 1,
        createdAt,
        updatedAt: createdAt,
        providerMetadata: {
          checkoutUrl: body.link,
          bindingReferenceKind: "reference"
        }
      }
    };
  }

  /**
   * CamPay-specific contract: input.externalReference is the CamPay transaction
   * reference, NOT the merchant reference. The caller must bind the result to the
   * original intent (merchant reference, amount, currency) before any effect.
   */
  async verifyPayment(
    input: VerifyPaymentInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<PaymentVerification>> {
    const gate = gateCapabilities(this.getCapabilityProfile(), ["collect"], context);
    if (!gate.ok) return gate;
    if (context.projectId !== this.options.projectId) {
      return failure("invalid_request", "Project is not authorized for this CamPay service.");
    }
    if (!safeProviderReference(input.externalReference)) {
      return failure("invalid_request", "Invalid CamPay transaction reference.");
    }

    let response;
    try {
      response = await this.options.client.getTransaction(input.externalReference);
    } catch {
      return failure("network_error", "CamPay transaction status could not be read.", true);
    }
    if (response.status === 401 || response.status === 403) {
      return failure("authentication_failed", "CamPay rejected status credentials.");
    }
    if (response.status === 429) return failure("rate_limited", "CamPay status query rate limited.", true);
    if (response.status < 200 || response.status >= 300) {
      return failure("provider_rejected", "CamPay status query was unsuccessful.", response.status >= 500, {
        httpStatus: response.status
      });
    }

    const body = response.body;
    const amount = parseWholeXaf(body?.amount);
    if (
      !body ||
      body.reference !== input.externalReference ||
      typeof body.external_reference !== "string" || !safeReference(body.external_reference) ||
      amount === undefined || amount < 1 ||
      (body.currency !== undefined && body.currency !== "XAF")
    ) {
      return failure("provider_rejected", "CamPay status contradicts the expected collection contract.");
    }

    let status;
    try {
      status = mapCampayStatus(body.status ?? "");
    } catch {
      return failure("provider_rejected", "CamPay returned an unrecognized transaction status.");
    }

    return {
      ok: true,
      value: {
        externalReference: body.external_reference,
        providerReference: body.reference,
        status,
        amount: { amountMinor: amount, currency: "XAF" },
        verifiedAt: this.now(),
        providerMetadata: {
          providerStatus: body.status,
          operator: body.operator,
          attemptMayBeRetried: body.status === "FAILED"
        }
      }
    };
  }

  async createRefund(
    _input: CreateRefundInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<Refund>> {
    const gate = gateCapabilities(this.getCapabilityProfile(), ["refunds"], context);
    if (!gate.ok) return gate;
    return failure("provider_rejected", "Refunds are not enabled for this pilot.");
  }

  async createPayout(
    _input: CreatePayoutInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<Payout>> {
    const gate = gateCapabilities(this.getCapabilityProfile(), ["payouts"], context);
    if (!gate.ok) return gate;
    return failure("provider_rejected", "Payouts are not enabled for this pilot.");
  }

  async getSettlement(
    _input: GetSettlementInput,
    context: ProviderOperationContext
  ): Promise<ProviderResult<Settlement>> {
    const gate = gateCapabilities(this.getCapabilityProfile(), ["settlement_status"], context);
    if (!gate.ok) return gate;
    return failure("provider_rejected", "Settlement status is not enabled for this pilot.");
  }
}
