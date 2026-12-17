import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Prisma, PrismaClient } from "../lib/generated/prisma/client";
import { dateChangeWritebackLabel, dispatchDeliveryDateChangeNotifications,
  saveDeliveryDateChangeResponse, DATE_CHANGE_NOTIFICATION_PURPOSE } from "../lib/notifications/deliveryDateChangeNotifications";
import { respondToNotificationGroup } from "../lib/notifications/deliveryNotificationGroupCustomer";
import { deliveryAddressGroupingKey } from "../lib/notifications/deliveryNotificationGrouping";
import { DeliveryNotificationProviderError } from "../lib/notifications/deliveryNotificationProviders";
import { buildOperationsAudit } from "../lib/notifications/deliveryOperationsAudit";

type Row = Record<string, unknown>;
const object = (v: unknown): Row => v && typeof v === "object" ? v as Row : {};
const originalDate = new Date("2030-01-08T00:00:00Z");
const newDate = new Date("2030-01-10T00:00:00Z");
const now = new Date("2029-11-30T18:00:00Z");
const scope = { orderType: "SO", orderNumber: "SO38056" };
const accepted = { provider: "ms_graph", httpStatus: 202, providerCode: "accepted", externalMessageId: "test-request-id" } as const;

function fixture() {
  const contact = { firstName: "James", lastName: "Conte", email: "test@example.invalid", phone1: "8015550100" };
  const address = { addressLine1: "2345 S Main Street", city: "Salt Lake City", state: "UT", postalCode: "84109" };
  const order = { id: "order", salespersonNumber: "1250", buyerGroup: "Appliance", customerDescription: "Example Customer",
    turnInDate: new Date("2026-12-21"), originalConfirmedDeliveryDate: null,
    locationDescription: "Test Job", address, contact, contactId: "contact", status: "Open", internalLifecycleStatus: "ACTIVE", confirmVia: null };
  const state = { confirmations: [{ id: "confirmation", ...scope, orderId: "order", deliveryGroupId: "delivery", deliveryDate: originalDate,
    contactId: "contact", status: "PENDING", requestedNewDate: null, requestedNewDateAt: null, confirmedAt: null,
    order, contact, linkExpiredAt: null, linkExpiresAt: null, requestedDateWritebackJobId: null, requestedDateWritebackStatus: null }] as Row[],
    events: [] as Row[], contacts: [{ salespersonNumber: "1250", salespersonName: "Salesperson", salespersonEmail: "rep@example.invalid", isActive: true }] as Row[],
    group: null as Row | null, failOutbox: false, sent: [] as Row[] };
  const match = (row: Row, where: Row): boolean => Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    const actual = row[key] ?? null;
    if (value instanceof Date) return actual instanceof Date && +actual === +value;
    if (value && typeof value === "object") {
      const filter = value as { in?: unknown[] };
      if (filter.in) return filter.in.includes(actual);
      throw new Error(`Unexpected fixture filter ${key}`);
    }
    return actual === value;
  });
  let sequence = 0;
  const apply = (rows: Row[], where: Row, data: Row) => {
    const matched = rows.filter(row => match(row, where));
    for (const row of matched) Object.assign(row, data, { updatedAt: new Date(+now + ++sequence) });
    return { count: matched.length };
  };
  const client = {
    order: {
      async findUniqueOrThrow({ where }: { where: Row }) {
        const row = state.confirmations.map(c => object(c.order)).find(order => match(order, where)); assert.ok(row); return row;
      },
      async updateMany({ where, data }: { where: Row; data: Row }) {
        return apply([...new Set(state.confirmations.map(c => object(c.order)))], where, data);
      },
    },
    deliveryAutomationNote: { async upsert({ create }: { create: Row }) { return create; } },
    async $transaction(run: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      const before = structuredClone({ confirmations: state.confirmations, events: state.events, group: state.group });
      try { return await run(client as unknown as Prisma.TransactionClient); }
      catch (error) { Object.assign(state, before); throw error; }
    },
    deliveryConfirmation: {
      async findFirst({ where }: { where: { orderId: string } }) {
        return state.confirmations.filter(row => row.orderId === where.orderId && row.confirmedAt)
          .sort((a, b) => +(a.confirmedAt as Date) - +(b.confirmedAt as Date))[0] ?? null;
      },
      async findUnique({ where }: { where: Row }) {
        const key = object(where.deliveryGroupId_deliveryDate);
        return structuredClone(state.confirmations.find(row => where.id ? row.id === where.id
          : row.deliveryGroupId === key.deliveryGroupId && +new Date(String(row.deliveryDate)) === +new Date(String(key.deliveryDate))) ?? null);
      },
      async findMany({ where }: { where: Row }) { return structuredClone(state.confirmations.filter(row => match(row, where))); },
      async updateMany({ where, data }: { where: Row; data: Row }) { return apply(state.confirmations, where, data); },
      async update({ where, data }: { where: Row; data: Row }) { apply(state.confirmations, where, data); return state.confirmations.find(row => match(row, where)); },
    },
    internalNotificationEvent: {
      async upsert({ create }: { create: Row }) {
        if (state.failOutbox) throw new Error("outbox unavailable");
        let event = state.events.find(row => row.orderDeliveryGroupId === create.orderDeliveryGroupId &&
          +new Date(String(row.deliveryDate)) === +new Date(String(create.deliveryDate)) && row.purpose === create.purpose);
        if (!event) {
          event = { recipientEmail: null, recipientName: null, providerName: null, providerMessageId: null, sentAt: null,
            reasonFailed: null, reasonSkipped: null, createdAt: now, updatedAt: now, ...structuredClone(create), id: `alert-${state.events.length}` };
          state.events.push(event);
        }
        return { id: event.id };
      },
      async findMany({ where, take, orderBy }: { where: Row; take?: number; orderBy?: Row[] }) {
        const rows = state.events.filter(row => match(row, where));
        const time = (v: unknown) => v instanceof Date ? +v : Date.parse(String(v));
        if (orderBy?.some(row => row.updatedAt)) rows.sort((a, b) => time(a.updatedAt) - time(b.updatedAt) || String(a.id).localeCompare(String(b.id)));
        return structuredClone(rows.slice(0, take ?? rows.length).map(row => ({ ...row,
          order: object(state.confirmations.find(c => c.orderId === row.orderId)?.order) })));
      },
      async updateMany({ where, data }: { where: Row; data: Row }) { return apply(state.events, where, data); },
    },
    salespersonContact: { async findMany({ where }: { where: { salespersonNumber: { in: string[] } } }) {
      return state.contacts.filter(row => row.isActive && where.salespersonNumber.in.includes(String(row.salespersonNumber)));
    } },
    deliveryNotificationGroup: {
      async findUnique() { return structuredClone(state.group); },
      async updateMany({ where, data }: { where: Row; data: Row }) { return state.group ? apply([state.group], where, data) : { count: 0 }; },
    },
  } as unknown as PrismaClient;
  const provider = { async sendEmail(input: { to: string; subject: string; textBody: string }) { state.sent.push(input); return accepted; } };
  const data = { status: "NEW_DATE_REQUESTED", requestedNewDate: newDate, requestedNewDateAt: now } satisfies Prisma.DeliveryConfirmationUpdateManyMutationInput;
  const save = (source: "SMS" | "WEBPAGE" = "WEBPAGE", confirmationId = "confirmation") => saveDeliveryDateChangeResponse(client, { confirmationId, source, data });
  const dispatch = (extra: Partial<Parameters<typeof dispatchDeliveryDateChangeNotifications>[0]> = {}) =>
    dispatchDeliveryDateChangeNotifications({ client, provider, orderScope: scope, ...extra });
  const group = () => {
    const confirmations = state.confirmations;
    state.group = { id: "group", linkToken: "token", intervalType: "DAY_42", deliveryDate: originalDate, responseAt: null,
      contactId: "contact", addressKey: deliveryAddressGroupingKey(address), attempts: [{ status: "SUBMITTED" }],
      members: confirmations.map(c => ({ deliveryConfirmationId: c.id, notificationEvent: {
        id: `event-${c.id}`, orderType: c.orderType, orderNumber: c.orderNumber, contactId: "contact", deliveryGroupId: c.deliveryGroupId,
        order: c.order, orderDeliveryGroup: { isActive: true, deliveryDate: originalDate,
          deliveryGroupLines: [{ lineNbr: 1, deliveryDate: originalDate, orderLine: { requestedOn: originalDate } }] },
      } })) };
  };
  return { state, client, save, dispatch, data, group };
}

async function main() {
  const checks: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Network forbidden in date-change validation"); };
  try {
    for (const source of ["WEBPAGE", "SMS"] as const) {
      const f = fixture(); assert.equal(await f.save(source), true); assert.equal(f.state.events.length, 1);
      const body = String(f.state.events[0].bodyPreview);
      assert.ok(body.includes("James Conte") && body.includes("Appliance") && body.includes("January 8, 2030") && body.includes("January 10, 2030"), body);
      assert.equal(await f.save(source), false); assert.equal(f.state.events.length, 1);
      assert.equal((await f.dispatch()).providerAcceptedCount, 1); assert.equal(f.state.sent.length, 1);
      assert.equal((await f.dispatch()).checked, 0); assert.equal(f.state.sent.length, 1);
      checks.push(`${source}: atomic accepted response, complete email, duplicate response/send suppressed`);
    }
    const rollback = fixture(); rollback.state.failOutbox = true;
    await assert.rejects(rollback.save(), /outbox/); assert.equal(rollback.state.confirmations[0].status, "PENDING");
    assert.equal(rollback.state.events.length, 0); checks.push("outbox failure rolls back response");
    for (const invalid of [originalDate, new Date("2030-01-07")]) {
      const f = fixture(); await assert.rejects(saveDeliveryDateChangeResponse(f.client, { confirmationId: "confirmation", source: "WEBPAGE", data: { ...f.data, requestedNewDate: invalid } }), /later/);
      assert.equal(f.state.confirmations[0].status, "PENDING"); assert.equal(f.state.events.length, 0);
    }
    const final = fixture(); final.state.confirmations[0].status = "CONFIRMED";
    assert.equal(await final.save(), false); assert.equal(final.state.events.length, 0); checks.push("same/earlier dates and resolved confirmations cannot create alerts");
    const missing = fixture(); await missing.save(); missing.state.contacts = [];
    assert.equal((await missing.dispatch()).missingRecipients, 1); assert.equal(missing.state.sent.length, 0);
    assert.equal(missing.state.events[0].status, "PENDING");
    missing.state.contacts = [{ salespersonNumber: "1250", salespersonEmail: "repaired@example.invalid", isActive: true }];
    await missing.dispatch(); assert.equal(missing.state.sent[0].to, "repaired@example.invalid"); checks.push("missing/inactive salesperson retained and recoverable after correction");
    const failed = fixture(); await failed.save();
    const rejected = await failed.dispatch({ provider: { async sendEmail() { throw new DeliveryNotificationProviderError({ provider: "ms_graph", providerCode: "INTERNAL_SEND_NOT_ACCEPTED", httpStatus: 403, message: "Rejected" }); } } });
    assert.equal(rejected.providerFailedCount, 1); assert.equal(failed.state.events[0].status, "FAILED"); assert.equal((await failed.dispatch()).checked, 0);
    const unknown = fixture(); await unknown.save();
    assert.equal((await unknown.dispatch({ provider: { async sendEmail() { throw new Error("lost response"); } } })).reconciliationRequiredCount, 1);
    assert.equal((await unknown.dispatch()).checked, 0); checks.push("provider rejection and uncertain outcome never auto-resend");
    const queued = fixture(); await queued.save(); queued.state.confirmations[0].requestedDateWritebackJobId = "erp-job";
    await queued.dispatch({ queueLookup: async () => ({ status: "succeeded", result: { status: "failed", reason: "line_mismatch" } }) });
    assert.ok(String(queued.state.sent[0].textBody).includes("Needs attention"));
    assert.equal(dateChangeWritebackLabel({ status: "succeeded", result: { status: "written", verification: { verified: true } } }, null), "Verified in Acumatica.");
    assert.notEqual(dateChangeWritebackLabel({ status: "succeeded", result: { status: "written", dryRun: true, verification: { verified: true } } }, null), "Verified in Acumatica.");
    const unavailable = fixture(); await unavailable.save(); unavailable.state.confirmations[0].requestedDateWritebackJobId = "erp-job";
    await unavailable.dispatch({ queueLookup: async () => { throw new Error("offline"); } }); assert.ok(String(unavailable.state.sent[0].textBody).includes("Status unavailable"));
    checks.push("ERP failure, dry run and unavailable status never misreported as verified; alert still sent");
    const scoped = fixture(); await scoped.save(); scoped.state.events.push({ ...scoped.state.events[0], id: "foreign", orderNumber: "OTHER" });
    await scoped.dispatch(); assert.equal(scoped.state.sent.length, 1); assert.equal(scoped.state.events[1].status, "PENDING");
    checks.push("worker order scope does not dispatch unrelated alerts");
    const concurrent = fixture(); await concurrent.save();
    await Promise.all([concurrent.dispatch(), concurrent.dispatch()]);
    assert.equal(concurrent.state.sent.length, 1); checks.push("concurrent worker passes claim only one email");
    const backlog = fixture(); await backlog.save();
    backlog.state.events = Array.from({ length: 51 }, (_, i) => ({ ...backlog.state.events[0], id: `missing-${i}`, orderId: "missing-order" }));
    backlog.state.events.push({ ...structuredClone(concurrent.state.events[0]), id: "ready", status: "PENDING", providerName: null,
      providerMessageId: null, sentAt: null, reasonFailed: null, reasonSkipped: null, updatedAt: now });
    const batch1 = await backlog.dispatch(), batch2 = await backlog.dispatch();
    assert.equal(backlog.state.sent.length, 1, JSON.stringify({batch1, batch2})); checks.push("missing-recipient backlog cannot starve a later ready alert");
    const later = fixture(); await later.save(); await later.dispatch();
    later.state.confirmations.push({ ...later.state.confirmations[0], id: "later", deliveryGroupId: "later-group", deliveryDate: newDate,
      requestedNewDate: null, requestedNewDateAt: null, status: "PENDING" });
    await saveDeliveryDateChangeResponse(later.client, { confirmationId: "later", source: "WEBPAGE", data: { ...later.data, requestedNewDate: new Date("2030-01-15") } });
    assert.equal(later.state.events.length, 2); checks.push("later legitimate delivery cycle gets a separate alert");
    for (const action of ["CONFIRM", "CHANGE_REQUEST", "REQUEST_DATE"] as const) {
      const f = fixture(); f.state.confirmations.push({ ...structuredClone(f.state.confirmations[0]), id: "second", orderId: "order-2", deliveryGroupId: "delivery-2", orderNumber: "SO37860",
        order: { ...object(f.state.confirmations[0].order), id: "order-2", salespersonNumber: "2000" } });
      f.state.contacts.push({ salespersonNumber: "2000", salespersonEmail: "second@example.invalid", isActive: true }); f.group();
      const ports = { refresh: async () => {}, confirm: async () => ({ jobId: "confirm-job", payload: {} }), requestDate: async () => ({ jobId: "date-job", payload: {} }) };
      await respondToNotificationGroup({ client: f.client, token: "token", source: "WEBPAGE", action, requestedDate: "2030-01-10", now,
        ports: ports as unknown as NonNullable<Parameters<typeof respondToNotificationGroup>[0]["ports"]> });
      assert.equal(f.state.events.length, action === "REQUEST_DATE" ? 2 : 0);
      if (action === "REQUEST_DATE") {
        await f.dispatch({ orderScope: undefined, queueLookup: async () => ({ status: "processing" }) });
        assert.deepEqual(f.state.sent.map(row => row.to).sort(), ["rep@example.invalid", "second@example.invalid"]);
      }
    }
    checks.push("multi-order bump alerts each assigned salesperson; confirmations/N-only do not alert");
    const groupRollback = fixture(); groupRollback.group(); groupRollback.state.failOutbox = true;
    await assert.rejects(respondToNotificationGroup({ client: groupRollback.client, token: "token", source: "SMS", action: "REQUEST_DATE",
      requestedDate: "2030-01-10", now, ports: { refresh: async () => {} } }), /outbox/);
    assert.equal(groupRollback.state.confirmations[0].status, "PENDING"); assert.equal(groupRollback.state.group?.responseAt, null);
    assert.equal(groupRollback.state.events.length, 0); checks.push("group response and alerts roll back together on storage failure");
    const enqueueFailure = fixture(); enqueueFailure.group();
    const failedQueue = await respondToNotificationGroup({ client: enqueueFailure.client, token: "token", source: "WEBPAGE", action: "REQUEST_DATE",
      requestedDate: "2030-01-10", now, ports: { refresh: async () => {}, requestDate: async () => { throw new Error("queue unavailable"); } } });
    assert.equal(failedQueue.outcome, "writeback_attention_required");
    assert.equal(enqueueFailure.state.events.length, 1);
    await enqueueFailure.dispatch(); assert.ok(String(enqueueFailure.state.sent[0].textBody).includes("could not be queued"));
    assert.equal(enqueueFailure.state.confirmations[0].status, "NEW_DATE_REQUESTED"); checks.push("ERP enqueue failure retains accepted bump and sends an honest salesperson alert");
    const audit = buildOperationsAudit({ reportDate: "2029-11-30", start: now, end: new Date(+now + 86400000), generatedAt: now,
      runs: [], events: [], confirmations: [], tenDay: [], holds: [], contacts: [], thankYou: [], inbound: [], coverage: [], jobs: {},
      internal: [{ ...scope, id: "missing", purpose: DATE_CHANGE_NOTIFICATION_PURPOSE, status: "PENDING", reasonSkipped: "missing_active_salesperson_email" }] });
    assert.equal(audit.sheets.Notifications[0].Interval, "42/41/40");
    assert.ok(audit.sheets.Attention.some(row => row.Category === "Salesperson date-change alert")); checks.push("recap classifies bump alerts correctly and exposes missing recipients");
    const worker = readFileSync(new URL("./delivery-notification-worker.ts", import.meta.url), "utf8");
    assert.ok(worker.includes("if (!options.dryRun)") && worker.includes("dispatchDeliveryDateChangeNotifications({ orderScope: noteScope })"));
    const page = readFileSync(new URL("../app/confirm/[token]/page.tsx", import.meta.url), "utf8");
    assert.ok(page.includes("saveDeliveryDateChangeResponse(prisma")); checks.push("webpage hook and scoped non-dry worker pump wired");
    console.log(JSON.stringify({ ok: true, checks, liveProviderCalls: 0, erpWrites: 0, databaseWrites: 0 }, null, 2));
  } finally { globalThis.fetch = originalFetch; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
