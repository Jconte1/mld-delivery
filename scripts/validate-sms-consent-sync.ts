/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import type { PrismaClient } from "../lib/generated/prisma/client";
import { recordSmsConsentSignal, recordTwilioSmsOptOutFailure, observeSmsOptOutMismatch,
  observeImportedSmsConsent, reconcileSmsConsentWritebacks, smsConsentJobOutcome } from "../lib/notifications/smsConsentSync";
import { handleTwilioInboundSms } from "../lib/notifications/handleTwilioInboundSms";
import { handleTwilioMessageStatus } from "../lib/notifications/handleTwilioMessageStatus";
import { handleTwilioGroupMessageStatus } from "../lib/notifications/handleTwilioGroupMessageStatus";
import { buildContactOptInWritebackPayload } from "../lib/notifications/contactOptInWritebackQueue";

const epoch = new Date("2030-01-01T00:00:00.000Z");
const at = (seconds: number) => new Date(+epoch + seconds * 1000);
const phone = "+13035550101";
const clone = <T>(value: T): T => structuredClone(value);
const equal = (a: any, b: any) => a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : a === b;
function matches(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([field, rule]: [string, any]) => {
    if (field === "OR") return rule.some((item: any) => matches(row, item));
    if (field === "AND") return rule.every((item: any) => matches(row, item));
    const value = row[field];
    if (rule === null) return value == null;
    if (typeof rule !== "object" || rule instanceof Date) return equal(value, rule);
    return Object.entries(rule).every(([op, expected]: [string, any]) => {
      if (op === "in") return expected.some((item: any) => equal(value, item));
      if (op === "not") return !equal(value ?? null, expected);
      if (op === "lte") return value <= expected;
      if (op === "lt") return value < expected;
      if (op === "gte") return value >= expected;
      return matches(value ?? {}, { [op]: expected });
    });
  });
}

// In-memory delegates deliberately model CAS timestamps, transactions, and queue timing.
function fixture() {
  let tables: Record<string, any[]> = {}, serial = 0, clock = 0, tail = Promise.resolve();
  let failOutbox = false;
  const client: any = {};
  const table = (name: string) => tables[name] ??= [];
  const apply = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data)) if (value !== undefined) {
      row[key] = value && typeof value === "object" && "increment" in value
        ? (row[key] ?? 0) + Number((value as any).increment) : clone(value);
    }
    row.updatedAt = new Date(+epoch + ++clock);
    return clone(row);
  };
  for (const name of ["smsConsentEvent", "smsConsentState", "smsOptOut", "contact", "contactOptInWritebackAction",
    "twilioInboundMessage", "twilioMessageStatusCallback", "notificationAttempt", "notificationEvent", "deliveryConfirmation",
    "orderThankYouAttempt", "orderThankYouEvent", "deliveryNotificationGroupAttempt", "deliveryNotificationGroup"]) {
    const find = (args: any) => table(name).filter(row => matches(row, args?.where));
    const create = async ({ data }: any) => {
      if (name === "contactOptInWritebackAction" && failOutbox) throw new Error("mock_outbox_unavailable");
      const row = { id: `${name}-${++serial}`, status: "PENDING", queueJobId: null, leaseExpiresAt: null,
        attempts: 0, enqueueGeneration: 0, processedAt: null, nextAttemptAt: epoch,
        createdAt: epoch, updatedAt: new Date(+epoch + ++clock), ...clone(data) };
      table(name).push(row); return clone(row);
    };
    client[name] = {
      findUnique: async (args: any) => clone(find(args)[0] ?? null),
      findUniqueOrThrow: async (args: any) => { const row = find(args)[0]; if (!row) throw Error(`missing_${name}`); return clone(row); },
      findFirst: async (args: any) => {
        let rows = find(args);
        if (args?.orderBy) for (const [key, direction] of Object.entries(args.orderBy)) rows = rows.sort((a, b) =>
          (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (direction === "desc" ? -1 : 1));
        return clone(rows[0] ?? null);
      },
      findMany: async (args: any) => clone(find(args).slice(0, args?.take)),
      create,
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const row of data) {
          if (skipDuplicates && row.dedupeKey && table(name).some(old => old.dedupeKey === row.dedupeKey)) continue;
          await create({ data: row }); count++;
        }
        return { count };
      },
      update: async ({ where, data }: any) => { const row = find({ where })[0]; if (!row) throw Error(`missing_${name}`); return apply(row, data); },
      updateMany: async ({ where, data }: any) => { const rows = find({ where }); rows.forEach(row => apply(row, data)); return { count: rows.length }; },
      upsert: async ({ where, create: data, update }: any) => {
        const row = find({ where })[0]; return row ? apply(row, update) : create({ data });
      },
    };
  }
  client.$queryRaw = async () => [];
  client.$transaction = async (fn: any) => {
    let release!: () => void;
    const oldTail = tail; tail = new Promise<void>(resolve => { release = resolve; });
    await oldTail;
    const before = clone(tables);
    try { return await fn(client); } catch (error) { tables = before; throw error; } finally { release(); }
  };
  table("contact").push(...[
    { id: "a", contactId: "a", phone1: "303-555-0101", phone2: null },
    { id: "b", contactId: "b", phone1: phone, phone2: null },
    { id: "other", contactId: "other", phone1: "+13035550999", phone2: null },
  ].map(row => ({ ...row, smsOptIn: true, emailOptIn: true, phoneCallOptIn: true, lastSyncedAt: epoch, updatedAt: epoch })));
  return { client: client as PrismaClient, table, failOutbox: (value: boolean) => { failOutbox = value; },
    signal: (eventKey: string, optedIn: boolean, seconds: number) => recordSmsConsentSignal({ client,
      phone, eventKey, optedIn, source: optedIn ? "twilio_start" : "twilio_stop", occurredAt: at(seconds), now: at(seconds) }),
    pump: (seconds: number, options: any = {}) => reconcileSmsConsentWritebacks({ client, now: at(seconds), ...options }),
  };
}

async function main() {
  const fetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("unexpected_live_network_call"); };
  const checks: string[] = [];
  try {
    const f = fixture();
    await f.signal("stop", false, 1);
    assert.equal(f.table("smsOptOut")[0].isActive, true);
    assert.equal(f.table("contactOptInWritebackAction").length, 2);
    assert.equal(f.table("contact")[0].smsOptIn, false);
    assert.equal(f.table("contact")[2].smsOptIn, true);
    assert.ok(f.table("contact").every(row => row.emailOptIn && row.phoneCallOptIn));
    await f.signal("stop", false, 1); assert.equal(f.table("contactOptInWritebackAction").length, 2);
    checks.push("STOP suppresses shared phone contacts only; duplicate does not repeat; email/phone-call unchanged");
    const payloads: any[] = [];
    await f.pump(2, { enqueue: async (payload: any) => { payloads.push(payload); return { jobId: `job-${payloads.length}` }; } });
    assert.equal(payloads.length, 2); assert.ok(payloads.every(row => row.smsOptIn === false && row.smsConsent.actionId));
    const verified = (value: boolean) => ({ status: "succeeded", result: { status: "written", dryRun: false,
      verification: { verified: true, after: { "Contact.AttributeCONTEXT": { exposed: true, value } } } } });
    await f.pump(65, { lookup: async () => verified(false) });
    assert.ok(f.table("contactOptInWritebackAction").every(row => row.status === "WRITTEN"));
    checks.push("durable actions queue exact false and mark written only after exact readback");
    await f.signal("start", true, 70);
    assert.equal(f.table("smsOptOut")[0].isActive, false);
    assert.equal(f.table("contact")[0].smsOptIn, true);
    const starts: any[] = [];
    await f.pump(71, { enqueue: async (payload: any) => { starts.push(payload); return { jobId: "start-job" }; } });
    assert.ok(starts.length === 2 && starts.every(row => row.smsOptIn && row.source === "twilio_start"));
    checks.push("START clears suppression, restores SMS only, and queues guarded true");
    await recordTwilioSmsOptOutFailure({ client: f.client, phone, providerCode: "21610", eventKey: "late-failure", occurredAt: at(3), now: at(80) });
    assert.equal(f.table("smsOptOut")[0].isActive, false);
    await recordTwilioSmsOptOutFailure({ client: f.client, phone, providerCode: "30003", eventKey: "not-optout" });
    assert.equal(f.table("smsConsentEvent").length, 3);
    checks.push("late 21610 cannot override newer START; unrelated failure ignored");
    const old = fixture(); await old.signal("s", false, 1); await old.signal("t", true, 2);
    const newest: any[] = [];
    await old.pump(3, { enqueue: async (payload: any) => { newest.push(payload); return { jobId: "new" }; } });
    assert.equal(newest.length, 2); assert.ok(newest.every(row => row.smsOptIn));
    assert.equal(old.table("contactOptInWritebackAction").filter(row => row.status === "REFUSED").length, 2);
    checks.push("pending old STOP is superseded before enqueue after START");
    const rollback = fixture(); rollback.failOutbox(true);
    await assert.rejects(rollback.signal("s", false, 1), /outbox/);
    assert.equal(rollback.table("smsConsentEvent").length, 0);
    assert.equal(rollback.table("smsOptOut").length, 0);
    rollback.failOutbox(false); await rollback.signal("s", false, 1);
    checks.push("outbox failure rolls back consent transaction and retry succeeds");
    const mismatch = fixture(); await mismatch.signal("s", false, 1);
    await mismatch.pump(2, { enqueue: async () => ({ jobId: "original" }) });
    assert.equal(await observeSmsOptOutMismatch({ client: mismatch.client, phone, contactIds: ["a"], now: at(3) }), 0);
    await mismatch.pump(65, { lookup: async () => verified(false) });
    mismatch.table("contact")[0].lastSyncedAt = at(70);
    assert.equal(await observeSmsOptOutMismatch({ client: mismatch.client, phone, contactIds: ["a"], now: at(71) }), 1);
    assert.equal(await observeSmsOptOutMismatch({ client: mismatch.client, phone, contactIds: ["a"], now: at(72) }), 0);
    checks.push("observed new ERP mismatch corrects again; pending action dedupes");
    const timeout = fixture(); await timeout.signal("s", false, 1);
    const identities: string[] = [];
    const enqueueTimeout = async (payload: any) => { identities.push(payload.smsConsent.actionId); throw Error("mock timeout after accepted enqueue"); };
    await timeout.pump(2, { contactIds: ["a"], enqueue: enqueueTimeout });
    await timeout.pump(65, { contactIds: ["a"], enqueue: enqueueTimeout });
    assert.equal(identities[0], identities[1]);
    for (const second of [130, 200, 270, 340]) await timeout.pump(second, { contactIds: ["a"], enqueue: enqueueTimeout });
    assert.equal(identities.length, 5);
    assert.equal(timeout.table("contactOptInWritebackAction")[0].status, "FAILED");
    assert.equal(timeout.table("contactOptInWritebackAction")[1].attempts, 0);
    checks.push("enqueue timeout keeps stable identity; five-attempt bound; contact scope preserved");
    const concurrent = fixture(); await concurrent.signal("s", false, 1);
    let calls = 0;
    await Promise.all([concurrent.pump(2, { contactIds: ["a"], enqueue: async () => ({ jobId: `j${++calls}` }) }),
      concurrent.pump(2, { contactIds: ["a"], enqueue: async () => ({ jobId: `j${++calls}` }) })]);
    assert.equal(calls, 1); checks.push("concurrent recovery pumps use CAS lease to enqueue once");
    const retry = fixture(); await retry.signal("s", false, 1);
    const retryIds: string[] = [];
    const retryEnqueue = async (payload: any) => { retryIds.push(payload.smsConsent.actionId); return { jobId: `retry-${retryIds.length}` }; };
    await retry.pump(2, { contactIds: ["a"], enqueue: retryEnqueue });
    await retry.pump(65, { contactIds: ["a"], lookup: async () => ({ status: "succeeded", result: {
      status: "failed", reason: "acumatica_error", errorMessage: "mock timeout" } }) });
    assert.equal(retry.table("contactOptInWritebackAction")[0].status, "PENDING");
    await retry.pump(200, { contactIds: ["a"], enqueue: retryEnqueue });
    assert.notEqual(retryIds[0], retryIds[1]);
    await retry.pump(265, { contactIds: ["a"], lookup: async () => verified(false) });
    assert.equal(retry.table("contactOptInWritebackAction")[0].status, "WRITTEN");
    checks.push("business failure inside succeeded queue job retries with new generation and verifies eventual success");
    const tied = fixture(); await tied.signal("start", true, 1); await tied.signal("stop", false, 1);
    await tied.signal("another-start", true, 1);
    assert.equal(tied.table("smsConsentState")[0].optedIn, false);
    await assert.rejects(recordSmsConsentSignal({ client: tied.client, phone: "+13035550888", eventKey: "stop",
      optedIn: false, source: "twilio_stop", now: at(2) }), /identity_mismatch/);
    checks.push("STOP wins equal timestamps; reused event identity cannot mutate another phone");
    const otherPhone = fixture(); otherPhone.table("contact")[0].phone2 = "+13035550777";
    otherPhone.table("smsOptOut").push({ id: "other-block", phone: "+13035550777", isActive: true, optedOutAt: epoch });
    await otherPhone.signal("s", false, 1); await otherPhone.signal("t", true, 2);
    assert.equal(otherPhone.table("contact")[0].smsOptIn, false);
    assert.equal(otherPhone.table("contactOptInWritebackAction").filter(row => row.targetValue && row.contactId === "a").length, 0);
    checks.push("START cannot clear a different suppressed phone on the same contact");
    assert.equal(smsConsentJobOutcome(verified(true), true), "written");
    assert.equal(smsConsentJobOutcome(verified(true), false), "failed");
    assert.equal(smsConsentJobOutcome({ status: "succeeded", result: { status: "failed", reason: "acumatica_error" } }), "retry");
    assert.equal(smsConsentJobOutcome({ status: "succeeded", result: { status: "written" } }), "failed");
    assert.equal(smsConsentJobOutcome({ status: "succeeded", result: { ...verified(false).result, dryRun: true } }), "failed");
    assert.equal(smsConsentJobOutcome({ status: "succeeded", result: { ...verified(false).result,
      verification: { ...verified(false).result.verification, verified: false } } }), "failed");
    assert.equal(smsConsentJobOutcome({ status: "succeeded", result: { status: "superseded" } }), "superseded");
    assert.equal(smsConsentJobOutcome({ status: "resolved" }), "failed");
    assert.throws(() => buildContactOptInWritebackPayload({ contactId: "a", smsOptIn: true, source: "manual", reason: "bad" }), /START/);
    checks.push("transport success, dry-run and missing/wrong verification never count as ERP success; unverified opt-in refused");

    const webhook = fixture();
    const inbound = (sid: string, body: string, kind: string, second: number) => handleTwilioInboundSms({ prismaClient: webhook.client,
      now: at(second), payload: { MessageSid: sid, From: phone, To: "+13035550000", Body: body, OptOutType: kind } });
    assert.equal((await inbound("SM-stop", "custom localized stop", "STOP", 1)).matchStatus, "OPTED_OUT");
    const start = await inbound("SM-start", "YES", "START", 2);
    assert.equal(start.matchStatus, "OPTED_IN"); assert.equal(start.responseMessage, null);
    assert.equal(webhook.table("contact")[0].smsOptIn, true);
    assert.equal((await inbound("SM-start", "YES", "START", 2)).duplicate, true);
    webhook.failOutbox(true); await assert.rejects(inbound("SM-retry", "STOP", "STOP", 3), /outbox/);
    webhook.failOutbox(false);
    assert.equal((await inbound("SM-retry", "STOP", "STOP", 4)).matchStatus, "OPTED_OUT");
    assert.equal(+webhook.table("smsConsentState")[0].occurredAt, +at(3));
    checks.push("real webhook handler prioritizes OptOutType, suppresses duplicate ACK, and retries ERROR with original timestamp");

    const callback = fixture();
    callback.table("notificationAttempt").push({ id: "attempt", externalMessageId: "SM-callback", notificationEventId: "event",
      channel: "SMS", provider: "twilio", recipient: phone, createdAt: at(1), attemptNumber: 1, status: "SUBMITTED",
      notificationEvent: { deliveryConfirmations: [] } });
    callback.table("notificationEvent").push({ id: "event", status: "SENT", deliveryConfirmations: [] });
    await handleTwilioMessageStatus({ prismaClient: callback.client, now: at(2), payload: {
      MessageSid: "SM-callback", MessageStatus: "failed", ErrorCode: "21610", To: phone } });
    assert.equal(callback.table("smsOptOut").length, 1);
    assert.equal(callback.table("contactOptInWritebackAction").length, 2);
    await handleTwilioMessageStatus({ prismaClient: callback.client, now: at(3), payload: {
      MessageSid: "SM-callback", MessageStatus: "failed", ErrorCode: "21610", To: phone } });
    assert.equal(callback.table("contactOptInWritebackAction").length, 2);
    checks.push("matched single callback records 21610 once through production handler");
    const group = fixture();
    group.table("deliveryNotificationGroupAttempt").push({ id: "ga", groupId: "g", channel: "SMS", provider: "twilio",
      recipient: phone, externalMessageId: "SM-group", createdAt: at(1), status: "SUBMITTED", attemptNumber: 1 });
    group.table("deliveryNotificationGroup").push({ id: "g", status: "SUBMITTED" });
    await handleTwilioGroupMessageStatus({ client: group.client, groupAttemptId: "ga", payload: {
      MessageSid: "SM-group", MessageStatus: "undelivered", ErrorCode: "21610", To: phone } });
    assert.equal(group.table("contactOptInWritebackAction").length, 2);
    await assert.rejects(handleTwilioGroupMessageStatus({ client: group.client, groupAttemptId: "ga", payload: {
      MessageSid: "SM-group", MessageStatus: "failed", ErrorCode: "21610", To: "+13035550999" } }), /identity/);
    assert.equal(group.table("contactOptInWritebackAction").length, 2);
    checks.push("matched group callback records suppression; wrong recipient cannot suppress another number");
    const invalid = fixture();
    invalid.table("contact")[0].phone1 = "123";
    await recordTwilioSmsOptOutFailure({ client: invalid.client, phone: "123", providerCode: "21211", eventKey: "invalid-123", occurredAt: at(1), now: at(1) });
    assert.equal(invalid.table("smsConsentEvent")[0].source, "twilio_invalid_number");
    assert.equal(invalid.table("contactOptInWritebackAction")[0].reason, "invalid_phone_number");
    assert.equal(invalid.table("contact")[0].smsOptIn, false);
    assert.equal(invalid.table("contact")[1].smsOptIn, true);
    await recordTwilioSmsOptOutFailure({ client: invalid.client, phone: "123", providerCode: "21211", eventKey: "invalid-123", occurredAt: at(1), now: at(2) });
    assert.equal(invalid.table("contactOptInWritebackAction").length, 1);
    invalid.table("contactOptInWritebackAction")[0].status = "WRITTEN";
    invalid.table("contact")[0].smsOptIn = true;
    invalid.table("contact")[0].lastSyncedAt = at(3);
    await observeImportedSmsConsent(invalid.client, ["a"]);
    assert.equal(invalid.table("contact")[0].smsOptIn, false);
    assert.equal(invalid.table("contactOptInWritebackAction")[1].source, "twilio_invalid_number");
    assert.equal(invalid.table("contactOptInWritebackAction")[1].reason, "invalid_phone_number");
    assert.ok(invalid.table("contact").every(row => row.emailOptIn && row.phoneCallOptIn));
    checks.push("21211 retains exact invalid number and reason; duplicate is idempotent; fresh import repairs drift without changing email or voice");
    console.log(JSON.stringify({ ok: true, checks, providerCalls: 0, erpCalls: 0, realDatabaseWrites: 0 }, null, 2));
  } finally { globalThis.fetch = fetch; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
