/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { Socket } from "node:net";

process.env.DATABASE_URL = "postgresql://validation:validation@localhost:1/validation";
process.env.MLD_QUEUE_BASE_URL = "https://queue.invalid";
process.env.MLD_QUEUE_TOKEN = "fixture";
process.env.DELIVERY_APP_BASE_URL = "https://delivery.invalid";
Object.defineProperty(Socket.prototype, "connect", { value: () => { throw Error("Validation forbids sockets"); } });

const now = new Date("2030-01-01T17:00:00Z");
const clone = <T>(value: T): T => structuredClone(value);
let rows: Record<string, any[]> = {};
let options: Record<string, any> = {};
let writes = 0, sms = 0, emails = 0, serial = 0;
const table = (name: string) => rows[name] ??= [];
function matches(row: any, where: any = {}): boolean {
  return Object.entries(where).every(([key, expected]: [string, any]) => {
    if (key === "OR") return expected.some((item: any) => matches(row, item));
    const actual = key === "attempts" ? table("orderThankYouAttempt").filter(a => a.orderThankYouEventId === row.id) : row[key];
    if (expected === null) return actual == null;
    if (typeof expected !== "object" || expected instanceof Date) return actual === expected;
    if (key === "orderType_orderNumber") return matches(row, expected);
    if ("in" in expected) return expected.in.includes(actual);
    if ("not" in expected) return actual != expected.not;
    if ("none" in expected) return !actual.some((a: any) => matches(a, expected.none));
    return matches(actual ?? {}, expected);
  });
}
const db: any = { $queryRaw: async () => [] };
for (const name of ["contact", "smsOptOut", "emailOptOut", "smsConsentEvent", "smsConsentState", "contactOptInWritebackAction", "orderThankYouAttempt", "orderThankYouEvent"]) {
  const find = (args: any) => table(name).filter(row => matches(row, args?.where));
  const create = async ({ data }: any) => {
    if (name === "contactOptInWritebackAction" && options.failSuppression) throw Error("mock_outbox_failure");
    const row = { id: `${name}-${++serial}`, status: "CREATED", createdAt: now, updatedAt: now, ...clone(data) };
    table(name).push(row); return clone(row);
  };
  const change = async (row: any, data: any) => {
    if (!row) throw Error(`missing_${name}`);
    if (name === "orderThankYouEvent" && data.firstSentAt && options.failAcceptedSave) throw Error("mock_accepted_save_failure");
    for (const [key, value] of Object.entries(data)) if (value !== undefined) row[key] = value && typeof value === "object" && "increment" in value ? (row[key] ?? 0) + Number(value.increment) : value;
    return clone(row);
  };
  db[name] = {
    create,
    createMany: async ({ data }: any) => { for (const item of data) await create({ data: item }); return { count: data.length }; },
    findMany: async (args: any) => clone(find(args)),
    findFirst: async (args: any) => clone(args?.orderBy?.attemptNumber === "desc" ? find(args).at(-1) ?? null : find(args)[0] ?? null),
    findUnique: async (args: any) => {
      const row = find(args)[0];
      if (!row) return null;
      return clone(name === "orderThankYouEvent" && args.include ? { ...row, attempts: table("orderThankYouAttempt").filter(a => a.orderThankYouEventId === row.id).toReversed() } : row);
    },
    findUniqueOrThrow: async (args: any) => { const row = find(args)[0]; if (!row) throw Error("missing"); return clone(row); },
    update: async ({ where, data }: any) => change(find({ where })[0], data),
    updateMany: async ({ where, data }: any) => { const found = find({ where }); await Promise.all(found.map(row => change(row, data))); return { count: found.length }; },
    upsert: async ({ where, create: data, update, include }: any) => {
      const row = find({ where })[0]; const result = row ? await change(row, update) : await create({ data });
      return name === "contact" && include ? { ...result, smsOptOuts: [], emailOptOuts: [] } : result;
    },
  };
}
db.$transaction = async (run: any) => {
  if (Array.isArray(run)) return Promise.all(run);
  const before = clone(rows);
  try { return await run(db); } catch (error) { rows = before; throw error; }
};
(globalThis as any).prisma = db;

async function main() {
  const { runOrderThankYou } = await import("../lib/notifications/orderThankYou");
  const { QueueErpClient } = await import("../lib/erp/queueErpClient");
  const { DeliveryNotificationProviderError } = await import("../lib/notifications/deliveryNotificationProviders");
  const { isInvalidSmsNumberRejection } = await import("../lib/notifications/thankYouInvalidPhoneFallback");
  const candidate = { OrderType: "SO", OrderNbr: "FIXTURE", Status: "Open", ShipVia: "DELIVERY SLC", Date: "2030-01-01", AttributeTHANKYOU: false };
  QueueErpClient.prototype.fetchDeliverySalesOrderByOrderNumber = async () => [{ ...candidate, ContactID: { value: "contact" } }];
  QueueErpClient.prototype.fetchDeliveryContactByContactId = async () => [{ ContactID: { value: "contact" },
    Phone1: { value: options.phone ?? "0000000000" }, Email: { value: options.email === undefined ? "fixture@example.invalid" : options.email },
    custom: { Contact: { AttributeCONTEXT: { value: "Opt-In" }, AttributeCONEMAIL: { value: options.emailOptIn === false ? "Opt-Out" : "Opt-In" }, AttributeCONPHONE: { value: "Opt-In" } } } }];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input)); assert.equal(url.hostname, "queue.invalid");
    if (url.pathname.endsWith("/reports/thank-you")) return Response.json({ jobId: "report" });
    if (url.pathname.endsWith("/jobs/report")) return Response.json({ status: "succeeded", result: { rows: [candidate] } });
    if (url.pathname.endsWith("/thank-you/mark-sent")) {
      assert(table("orderThankYouAttempt").some(a => a.success), "writeback requires accepted notification");
      assert.equal(JSON.parse(String(init?.body)).orderNbr, "FIXTURE");
      if (options.failWriteback) return new Response("mock_queue_failure", { status: 503 });
      writes++; return Response.json({ jobId: "writeback" });
    }
    throw Error(`Unexpected mocked path ${url.pathname}`);
  };
  const provider = {
    sendSms: async () => {
      sms++;
      if (options.smsAccepted) return { provider: "twilio" as const, externalMessageId: "sms-id", providerCode: "queued", httpStatus: 201 };
      if (options.smsUnknown) throw Error("mock_sms_timeout");
      throw new DeliveryNotificationProviderError({ provider: "twilio", providerCode: options.code ?? "21211", httpStatus: 400,
        externalMessageId: options.smsMessageId ?? null, message: "mock_invalid_number" });
    },
    sendEmail: async (input: { to: string; textBody: string }) => {
      emails++; assert.equal(input.to, "fixture@example.invalid");
      assert.match(input.textBody, /salesperson|Questions|Contact/);
      assert(table("smsOptOut").some(row => row.source === "twilio_invalid_number"));
      if (options.emailUnknown) throw Error("mock_email_timeout");
      if (options.emailRejected) throw new DeliveryNotificationProviderError({ provider: "ms_graph", httpStatus: 400, message: "mock_email_rejected" });
      return { provider: "ms_graph" as const, externalMessageId: "email-id", providerCode: "accepted", httpStatus: 202 };
    },
  };
  const run = () => runOrderThankYou({ send: true, now, provider });
  const reset = (settings: Record<string, any> = {}) => {
    rows = {}; options = settings; writes = sms = emails = 0;
    if (settings.emailOptOut) table("emailOptOut").push({ email: "fixture@example.invalid", isActive: true });
  };
  const cases: string[] = [];
  reset();
  const success = await run();
  assert.equal(success.sent, 1, JSON.stringify(success)); assert.equal(success.failed, 0); assert.equal(success.attemptsCreated, 2);
  assert.equal(writes, 1); assert.equal(sms, 1); assert.equal(emails, 1);
  assert.deepEqual(table("orderThankYouAttempt").map(a => [a.channel, a.status]), [["SMS", "FAILED"], ["EMAIL", "SUBMITTED"]]);
  assert.equal(table("orderThankYouEvent")[0].selectedChannel, "EMAIL");
  assert.equal(table("smsConsentEvent")[0].source, "twilio_invalid_number");
  assert.equal(table("contactOptInWritebackAction")[0].reason, "invalid_phone_number");
  assert.equal(table("contact")[0].smsOptIn, false); assert.equal(table("contact")[0].emailOptIn, true); assert.equal(table("contact")[0].phoneCallOptIn, true);
  const repeated = await run(); assert.equal(repeated.sent, 0); assert.equal(emails, 1); assert.equal(sms, 1); assert.equal(writes, 1);
  cases.push("actual runner: invalid SMS suppressed, opted-in email accepted, THANKYOU queued once, repeat blocked, failed SMS history retained");
  reset();
  const concurrent = await Promise.all([run(), run()]);
  assert.equal(concurrent.reduce((total, result) => total + result.sent, 0), 1);
  assert.equal(sms, 1); assert.equal(emails, 1); assert.equal(writes, 1);
  cases.push("concurrent runner claims produce one failed SMS, one fallback email and one writeback");
  for (const settings of [{ emailOptIn: false }, { emailOptOut: true }, { email: null }, { email: "bad-address" }]) {
    reset(settings); const result = await run(); assert.equal(result.sent, 0); assert.equal(emails, 0); assert.equal(writes, 0);
    assert.equal(result.failed, 1); assert.equal(table("contact")[0].smsOptIn, false);
    cases.push(`no fallback without eligible email: ${JSON.stringify(settings)}`);
  }
  for (const settings of [{ smsUnknown: true }, { code: "21612" }, { code: "21610" }]) {
    reset(settings); await run(); assert.equal(emails, 0); assert.equal(writes, 0);
    assert.equal(table("smsConsentEvent").some(e => e.source === "twilio_invalid_number"), false);
    cases.push(`invalid-number recovery cannot be triggered by ${JSON.stringify(settings)}`);
  }
  reset({ smsAccepted: true }); assert.equal((await run()).sent, 1); assert.equal(emails, 0); assert.equal(table("smsOptOut").length, 0);
  cases.push("accepted SMS sends no fallback and creates no suppression");
  reset({ smsMessageId: "provider-id" });
  assert.equal((await run()).reconciliationRequiredCount, 1);
  assert.equal(emails, 0); assert.equal(table("smsOptOut").length, 0); assert.equal(writes, 0);
  cases.push("contradictory rejection carrying a provider message ID requires reconciliation without suppression or fallback");
  for (const settings of [{ emailUnknown: true }, { failAcceptedSave: true }]) {
    reset(settings); const result = await run(); assert.equal(result.reconciliationRequiredCount, 1); assert.equal(writes, 0);
    await run(); assert.equal(emails, 1); assert.equal(sms, 1);
    cases.push(`uncertain/accepted-but-unrecorded email cannot resend: ${JSON.stringify(settings)}`);
  }
  reset({ emailRejected: true }); assert.equal((await run()).failed, 1); assert.equal(writes, 0);
  assert.equal(table("orderThankYouAttempt")[1].status, "FAILED"); cases.push("definitive email rejection retains both failures and no THANKYOU writeback");
  reset({ failWriteback: true }); const queueFailure = await run(); assert.equal(queueFailure.sent, 1); assert.equal(queueFailure.writebackQueueFailures, 1);
  await run(); assert.equal(emails, 1); cases.push("writeback queue failure cannot cause duplicate fallback email");
  reset({ failSuppression: true }); assert.equal((await run()).failed, 1); assert.equal(emails, 0); assert.equal(writes, 0);
  assert.equal(table("smsOptOut").length, 0); assert.equal(table("contact")[0].smsOptIn, true); cases.push("suppression outbox failure rolls back and stops fallback");
  reset({ phone: "123" }); assert.equal((await run()).sent, 1); assert.equal(table("smsConsentEvent")[0].phone, "123");
  cases.push("non-E164 rejected number retained exactly without fabricating a telephone number");
  assert.equal(isInvalidSmsNumberRejection(new DeliveryNotificationProviderError({ provider: "twilio", providerCode: "21211", httpStatus: 400, externalMessageId: "already-accepted", message: "ambiguous" })), false);
  assert.equal(isInvalidSmsNumberRejection(new DeliveryNotificationProviderError({ provider: "twilio", providerCode: "21211", httpStatus: 500, message: "ambiguous" })), false);
  cases.push("ambiguous provider responses cannot authorize invalid-number fallback");
  console.log(JSON.stringify({ ok: true, passed: cases.length, cases, liveProviderCalls: 0, liveErpCalls: 0, liveQueueCalls: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
