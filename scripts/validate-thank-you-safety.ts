import assert from "node:assert/strict";
import { Socket } from "node:net";
import { thankYouAttemptRequiresReconciliation, thankYouSummaryHealthy, thankYouWritebackVerified } from "../lib/notifications/thankYouSafety";

process.env.DATABASE_URL = "postgresql://validation:validation@localhost:1/validation";
process.env.MLD_QUEUE_BASE_URL = "https://queue.invalid";
process.env.MLD_QUEUE_TOKEN = "fixture";
Object.defineProperty(Socket.prototype, "connect", { value: () => { throw Error("Validation forbids sockets"); } });
type Row = Record<string, unknown>;
let job: Row = {};
let existing: Row | null = null;
let reportMode = false;
const event: Row = { id: "fixture", orderType: "SO", orderNumber: "FIXTURE", firstSentAt: new Date(), acumaticaWritebackJobId: "fixture-job" };
const updates: Row[] = [];
const db = { smsOptOut: { findMany: async () => [] }, emailOptOut: { findMany: async () => [] }, orderThankYouEvent: {
  findMany: async () => [event],
  findUnique: async ({ include }: { include: { attempts: { take?: number } } }) => {
    assert.equal(include.attempts.take, undefined, "older uncertain attempts must not be hidden by latest-only loading");
    return existing;
  },
  update: async ({ data }: { data: Row }) => { updates.push(data); return { ...event, ...data }; },
} };
(globalThis as unknown as { prisma: unknown }).prisma = db;
globalThis.fetch = async (input, options) => {
  if (reportMode) {
    const url = new URL(String(input));
    assert.equal(url.hostname, "queue.invalid");
    if (url.pathname === "/api/erp/jobs/reports/thank-you") return Response.json({ jobId: "report" });
    assert.equal(url.pathname, "/api/erp/jobs/report");
    return Response.json({ status: "succeeded", result: { rows: [{ OrderType: "SO", OrderNbr: "FIXTURE", Status: "Open", ShipVia: "DELIVERY SLC", AttributeTHANKYOU: false }] } });
  }
  assert.equal(String(input), "https://queue.invalid/api/erp/jobs/fixture-job");
  assert.equal(options?.method, "GET");
  return Response.json(job);
};

async function main() {
  const { orderThankYouIsDue, runScheduledOrderThankYou, reconcileOrderThankYouWritebacks, runOrderThankYou } = await import("../lib/notifications/orderThankYou");
  let passed = 0;
  for (const [localTime, expected] of [["09:59", false], ["10:00", true], ["10:01", true], ["18:30", true], ["23:59", true], ["00:00", false], ["10:99", false], ["24:00", false]] as const) {
    for (const enabled of [undefined, "", "  ", "true", " TRUE "]) {
      assert.equal(orderThankYouIsDue({ localTime, enabled }), expected); passed++;
    }
    for (const enabled of ["false", " FALSE "]) {
      assert.equal(orderThankYouIsDue({ localTime, enabled }), false); passed++;
    }
  }
  for (const [attempt, uncertain] of [
    [{ status: "FAILED", httpStatus: 500 }, true], [{ status: "FAILED", httpStatus: 408 }, true],
    [{ status: "FAILED", errorMessage: "timeout" }, true], [{ status: "FAILED" }, true],
    [{ status: "CREATED" }, true], [{ status: "SUBMITTED" }, true], [{ status: "DELIVERED" }, true],
    [{ status: "FAILED", httpStatus: 400 }, false], [{ status: "FAILED", httpStatus: 429 }, false],
    [{ status: "FAILED", providerCode: "TOKEN_REQUEST_FAILED" }, false],
    [{ status: "FAILED", errorMessage: "[provider_failure:PRE_TRANSMISSION] invalid configuration" }, false],
    [{ status: "FAILED", errorMessage: "[provider_failure:REJECTED] bad number" }, false],
    [{ status: "FAILED", httpStatus: 400, externalMessageId: "provider-id" }, true],
  ] as const) { assert.equal(thankYouAttemptRequiresReconciliation(attempt), uncertain); passed++; }
  const healthy = { ok: true, sent: 2, failed: 0, reconciliationRequiredCount: 0, discoveryErrors: 0, writebackQueueFailures: 0 };
  assert.equal(thankYouSummaryHealthy(healthy), true); passed++;
  for (const field of ["failed", "reconciliationRequiredCount", "discoveryErrors", "writebackQueueFailures"]) {
    assert.equal(thankYouSummaryHealthy({ ...healthy, [field]: 1 }), false); passed++;
  }
  const proof = { verified: true, source: "ERP_GET", field: "THANKYOU", value: true, orderType: "SO", orderNumber: "FIXTURE" };
  for (const [result, verified] of [
    [{ ok: true, result: { verification: proof } }, true],
    [{ ok: true }, false], [{ ok: false, result: { verification: proof } }, false],
    [{ ok: true, result: { verification: { ...proof, value: false } } }, false],
    [{ ok: true, result: { verification: { ...proof, orderNumber: "OTHER" } } }, false],
    [{ ok: true, result: { verification: { ...proof, orderType: "PL" } } }, false],
  ] as const) {
    job = { status: "succeeded", result };
    assert.equal(thankYouWritebackVerified(job, { orderType: "SO", orderNumber: "FIXTURE" }), verified);
    updates.length = 0;
    const reconciled = await reconcileOrderThankYouWritebacks();
    assert.equal(reconciled.completed, verified ? 1 : 0);
    assert.equal(updates[0].acumaticaWritebackStatus, verified ? "written" : "verification_required");
    assert.equal(Boolean(updates[0].acumaticaWritebackCompletedAt), verified);
    assert.equal(reconciled.requeued, 0, "proof failure cannot trigger notification or writeback replay"); passed++;
  }
  // Exercise the real scheduler with isolated lock storage and task results.
  for (const field of [null, "failed", "reconciliationRequiredCount", "discoveryErrors", "writebackQueueFailures"] as const) {
    let lock: Row | null = null, runs = 0;
    const client = { deliveryIntervalSchedulerRun: {
      findUnique: async () => lock,
      create: async ({ data }: { data: Row }) => { lock = { id: "lock", status: "RUNNING", retryCount: 0, ...data }; return lock; },
      update: async ({ data }: { data: Row }) => { assert.ok(lock); Object.assign(lock, data); return lock; },
      updateMany: async () => { throw Error("Automatic retry forbidden in validation"); },
    } } as unknown as NonNullable<Parameters<typeof runScheduledOrderThankYou>[0]>["client"];
    const summary = { ...healthy, ...(field ? { [field]: 1, ok: false } : {}) };
    const options = { now: new Date("2026-12-15T23:30:00Z"), client,
      run: async () => { runs++; return summary; } };
    const first = await runScheduledOrderThankYou(options);
    assert.equal(first.ok, !field, JSON.stringify(first));
    assert.equal((lock as Row | null)?.status, field ? "FAILED" : "SUCCESS");
    const repeated = await runScheduledOrderThankYou(options);
    assert.match(repeated.phase, field === "reconciliationRequiredCount" ? /reconciliation_required/ : field ? /requires_retry_flag/ : /already_completed/);
    assert.equal(runs, 1, "late repeated tick cannot resubmit"); passed++;
  }
  reportMode = true;
  const provider = { sendEmail: async () => { throw Error("Provider must not be called"); }, sendSms: async () => { throw Error("Provider must not be called"); } };
  for (const attempts of [
    [{ status: "FAILED", httpStatus: 500 }], [{ status: "FAILED", httpStatus: 408 }],
    [{ status: "CREATED" }],
    [{ status: "FAILED", httpStatus: 400 }, { status: "FAILED", errorMessage: "old uncertain transmission" }],
    [],
  ]) {
    existing = { id: "existing", firstSentAt: null, status: attempts.length ? "FAILED" : "PENDING", attempts };
    const result = await runOrderThankYou({ send: true, orderType: "SO", orderNumber: "FIXTURE", provider });
    assert.equal(result.ok, false);
    assert.equal(result.reconciliationRequiredCount, 1);
    assert.equal(result.attemptsCreated, 0);
    assert.equal(result.sent, 0); passed++;
  }
  existing = { id: "accepted", firstSentAt: new Date(), status: "SENT", attempts: [] };
  const accepted = await runOrderThankYou({ send: true, orderType: "SO", orderNumber: "FIXTURE", provider });
  assert.equal(accepted.skipReasons.already_sent, 1);
  assert.equal(accepted.attemptsCreated, 0); passed++;
  console.log(JSON.stringify({ ok: true, passed, liveProviderCalls: 0, liveQueueCalls: 0, liveErpCalls: 0, databaseWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
