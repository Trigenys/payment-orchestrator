import type { Pool } from "pg";
import type { ProviderEnvironment } from "../providers/capabilities.js";

export type PaymentLinkStatus = "creating" | "pending" | "paid" | "failed" | "creation_failed";

export interface PaymentLinkRecord {
  readonly environment: ProviderEnvironment;
  readonly requestId: string;
  readonly reference?: string;
  readonly accountId: string;
  readonly plan: string;
  readonly months: number;
  readonly amountXaf: number;
  readonly fingerprint: string;
  readonly phoneHint?: string;
  readonly linkUrl?: string;
  readonly status: PaymentLinkStatus;
  readonly providerStatus?: string;
  readonly lastErrorCode?: string;
  readonly expiresAt: string;
  readonly lastCheckedAt?: string;
  readonly extensionAppliedAt?: string;
  readonly createdAt: string;
}

export type NewPaymentLink = Pick<
  PaymentLinkRecord,
  "requestId" | "accountId" | "plan" | "months" | "amountXaf" | "fingerprint" | "phoneHint" | "expiresAt"
>;

export interface PaymentLinkStore {
  /** Insert-or-read keyed by request_id. `created` is true only for the first caller. */
  begin(link: NewPaymentLink): Promise<{ record: PaymentLinkRecord; created: boolean }>;
  /** creation_failed -> creating, for a retry of a definitively rejected creation. */
  restart(requestId: string, expiresAt: string): Promise<boolean>;
  complete(requestId: string, reference: string, linkUrl: string): Promise<void>;
  /** `unknown` keeps the row in `creating`: the PSP may have created a link. */
  fail(requestId: string, code: string, definitive: boolean): Promise<void>;
  byRequestId(requestId: string): Promise<PaymentLinkRecord | undefined>;
  byReference(reference: string): Promise<PaymentLinkRecord | undefined>;
  /** Adopts a PSP reference for a row stuck in `creating` (callback arrived first). */
  adoptReference(requestId: string, reference: string): Promise<boolean>;
  /** paid is terminal: it is never downgraded. */
  recordCheck(reference: string, status: "pending" | "failed" | "paid", providerStatus: string, at: string): Promise<void>;
  markExtended(reference: string, at: string): Promise<void>;
  noteError(reference: string, code: string): Promise<void>;
}

interface Row {
  environment: ProviderEnvironment; request_id: string; reference: string | null;
  account_id: string; plan: string; months: number; amount_xaf: number; fingerprint: string;
  phone_hint: string | null; link_url: string | null; status: PaymentLinkStatus;
  provider_status: string | null; last_error_code: string | null; expires_at: Date;
  last_checked_at: Date | null; extension_applied_at: Date | null; created_at: Date;
}

function toRecord(row: Row): PaymentLinkRecord {
  return {
    environment: row.environment, requestId: row.request_id,
    ...(row.reference ? { reference: row.reference } : {}),
    accountId: row.account_id, plan: row.plan, months: row.months, amountXaf: row.amount_xaf,
    fingerprint: row.fingerprint,
    ...(row.phone_hint ? { phoneHint: row.phone_hint } : {}),
    ...(row.link_url ? { linkUrl: row.link_url } : {}),
    status: row.status,
    ...(row.provider_status ? { providerStatus: row.provider_status } : {}),
    ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
    expiresAt: row.expires_at.toISOString(),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at.toISOString() } : {}),
    ...(row.extension_applied_at ? { extensionAppliedAt: row.extension_applied_at.toISOString() } : {}),
    createdAt: row.created_at.toISOString()
  };
}

export class PostgresPaymentLinkStore implements PaymentLinkStore {
  constructor(private readonly pool: Pool, private readonly environment: ProviderEnvironment) {}

  async begin(link: NewPaymentLink) {
    const inserted = await this.pool.query<Row>(
      `INSERT INTO campay_payment_links
        (environment,request_id,account_id,plan,months,amount_xaf,fingerprint,phone_hint,status,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'creating',$9)
       ON CONFLICT (environment,request_id) DO NOTHING
       RETURNING *`,
      [this.environment, link.requestId, link.accountId, link.plan, link.months, link.amountXaf,
       link.fingerprint, link.phoneHint ?? null, link.expiresAt]
    );
    if (inserted.rows[0]) return { record: toRecord(inserted.rows[0]), created: true };
    const existing = await this.byRequestId(link.requestId);
    if (!existing) throw new Error("Payment link row vanished after conflict.");
    return { record: existing, created: false };
  }

  async restart(requestId: string, expiresAt: string) {
    const result = await this.pool.query(
      `UPDATE campay_payment_links
         SET status='creating', last_error_code=NULL, expires_at=$3, updated_at=now()
       WHERE environment=$1 AND request_id=$2 AND status='creation_failed'`,
      [this.environment, requestId, expiresAt]
    );
    return result.rowCount === 1;
  }

  async complete(requestId: string, reference: string, linkUrl: string) {
    await this.pool.query(
      `UPDATE campay_payment_links
         SET reference=COALESCE(reference,$3), link_url=$4,
             status=CASE WHEN status='creating' THEN 'pending' ELSE status END, updated_at=now()
       WHERE environment=$1 AND request_id=$2`,
      [this.environment, requestId, reference, linkUrl]
    );
  }

  async fail(requestId: string, code: string, definitive: boolean) {
    await this.pool.query(
      `UPDATE campay_payment_links
         SET status=CASE WHEN $4 AND status='creating' THEN 'creation_failed' ELSE status END,
             last_error_code=$3, updated_at=now()
       WHERE environment=$1 AND request_id=$2`,
      [this.environment, requestId, code, definitive]
    );
  }

  async byRequestId(requestId: string) {
    const found = await this.pool.query<Row>(
      "SELECT * FROM campay_payment_links WHERE environment=$1 AND request_id=$2",
      [this.environment, requestId]
    );
    return found.rows[0] ? toRecord(found.rows[0]) : undefined;
  }

  async byReference(reference: string) {
    const found = await this.pool.query<Row>(
      "SELECT * FROM campay_payment_links WHERE environment=$1 AND reference=$2",
      [this.environment, reference]
    );
    return found.rows[0] ? toRecord(found.rows[0]) : undefined;
  }

  async adoptReference(requestId: string, reference: string) {
    const result = await this.pool.query(
      `UPDATE campay_payment_links SET reference=$3, status='pending', updated_at=now()
       WHERE environment=$1 AND request_id=$2 AND reference IS NULL AND status='creating'`,
      [this.environment, requestId, reference]
    );
    return result.rowCount === 1;
  }

  async recordCheck(reference: string, status: "pending" | "failed" | "paid", providerStatus: string, at: string) {
    await this.pool.query(
      `UPDATE campay_payment_links
         SET status=CASE WHEN status='paid' THEN 'paid' ELSE $3 END,
             provider_status=$4, last_checked_at=$5, updated_at=now()
       WHERE environment=$1 AND reference=$2`,
      [this.environment, reference, status, providerStatus, at]
    );
  }

  async markExtended(reference: string, at: string) {
    await this.pool.query(
      `UPDATE campay_payment_links
         SET extension_applied_at=COALESCE(extension_applied_at,$3), last_error_code=NULL, updated_at=now()
       WHERE environment=$1 AND reference=$2`,
      [this.environment, reference, at]
    );
  }

  async noteError(reference: string, code: string) {
    await this.pool.query(
      `UPDATE campay_payment_links SET last_error_code=$3, updated_at=now()
       WHERE environment=$1 AND reference=$2`,
      [this.environment, reference, code]
    );
  }
}

/** Reference implementation of the store contract, used by route and service tests. */
export class InMemoryPaymentLinkStore implements PaymentLinkStore {
  readonly rows = new Map<string, PaymentLinkRecord>();
  constructor(private readonly environment: ProviderEnvironment = "sandbox") {}

  private patch(requestId: string, change: Partial<PaymentLinkRecord>): void {
    const row = this.rows.get(requestId);
    if (row) this.rows.set(requestId, { ...row, ...change });
  }

  private idOf(reference: string): string | undefined {
    for (const [id, row] of this.rows) if (row.reference === reference) return id;
    return undefined;
  }

  async begin(link: NewPaymentLink) {
    const existing = this.rows.get(link.requestId);
    if (existing) return { record: existing, created: false };
    const record: PaymentLinkRecord = {
      environment: this.environment, ...link, status: "creating", createdAt: new Date().toISOString()
    };
    this.rows.set(link.requestId, record);
    return { record, created: true };
  }

  async restart(requestId: string, expiresAt: string) {
    const row = this.rows.get(requestId);
    if (row?.status !== "creation_failed") return false;
    this.patch(requestId, { status: "creating", lastErrorCode: undefined, expiresAt });
    return true;
  }

  async complete(requestId: string, reference: string, linkUrl: string) {
    const row = this.rows.get(requestId);
    if (!row) return;
    this.patch(requestId, {
      reference: row.reference ?? reference, linkUrl,
      status: row.status === "creating" ? "pending" : row.status
    });
  }

  async fail(requestId: string, code: string, definitive: boolean) {
    const row = this.rows.get(requestId);
    if (!row) return;
    this.patch(requestId, {
      lastErrorCode: code,
      status: definitive && row.status === "creating" ? "creation_failed" : row.status
    });
  }

  async byRequestId(requestId: string) { return this.rows.get(requestId); }

  async byReference(reference: string) {
    const id = this.idOf(reference);
    return id ? this.rows.get(id) : undefined;
  }

  async adoptReference(requestId: string, reference: string) {
    const row = this.rows.get(requestId);
    if (!row || row.reference || row.status !== "creating") return false;
    this.patch(requestId, { reference, status: "pending" });
    return true;
  }

  async recordCheck(reference: string, status: "pending" | "failed" | "paid", providerStatus: string, at: string) {
    const id = this.idOf(reference);
    if (!id) return;
    const row = this.rows.get(id)!;
    this.patch(id, { status: row.status === "paid" ? "paid" : status, providerStatus, lastCheckedAt: at });
  }

  async markExtended(reference: string, at: string) {
    const id = this.idOf(reference);
    if (!id) return;
    const row = this.rows.get(id)!;
    this.patch(id, { extensionAppliedAt: row.extensionAppliedAt ?? at, lastErrorCode: undefined });
  }

  async noteError(reference: string, code: string) {
    const id = this.idOf(reference);
    if (id) this.patch(id, { lastErrorCode: code });
  }
}
