import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { migrate } from "../src/storage/postgres/migrate.js";
import { PostgresPaymentLinkStore } from "../src/subscription/payment-link-store.js";

const url = process.env.POSTGRES_TEST_URL;

test("postgres payment-link store: idempotent begin, reference adoption, paid is terminal, environments isolated", {
  skip: url ? false : "POSTGRES_TEST_URL not configured"
}, async () => {
  const pool = new Pool({ connectionString: url!, max: 4 });
  try {
    await migrate(pool);
    await migrate(pool); // a second apply writes nothing and must not fail
    const sandbox = new PostgresPaymentLinkStore(pool, "sandbox");
    const live = new PostgresPaymentLinkStore(pool, "live");
    const id = `req-${randomUUID()}`;
    const reference = `ref-${randomUUID()}`;
    const link = {
      requestId: id, accountId: "acct-1", plan: "eli_monthly", months: 1, amountXaf: 2500,
      fingerprint: "a".repeat(64), phoneHint: "+2376••••56", expiresAt: "2026-04-02T23:30:00.000Z"
    };

    const [first, second] = await Promise.all([sandbox.begin(link), sandbox.begin(link)]);
    assert.equal([first.created, second.created].filter(Boolean).length, 1, "exactly one concurrent caller creates");
    assert.equal((await live.byRequestId(id)), undefined, "live never sees sandbox rows");

    await sandbox.complete(id, reference, "https://demo.campay.net/pay/x");
    assert.equal((await sandbox.byReference(reference))?.status, "pending");
    await sandbox.recordCheck(reference, "paid", "SUCCESSFUL", "2026-03-31T23:31:00.000Z");
    await sandbox.recordCheck(reference, "pending", "PENDING", "2026-03-31T23:32:00.000Z");
    assert.equal((await sandbox.byReference(reference))?.status, "paid", "paid is never downgraded");
    await sandbox.markExtended(reference, "2026-03-31T23:33:00.000Z");
    assert.ok((await sandbox.byReference(reference))?.extensionAppliedAt);
  } finally {
    await pool.end();
  }
});
