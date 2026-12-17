import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import type { PrismaClient } from "../lib/generated/prisma/client";
import { calendarDeliveryDate, originalDeliveryRequiredBy, originalDeliveryPolicyMessage,
  originalDeliveryGroupPolicyMessage, captureOriginalConfirmedDeliveryDate } from "../lib/notifications/originalConfirmedDeliveryDate";
import { render30DayDeliveryReminderSms, render30DayDeliveryReminderEmail } from "../lib/notifications/deliveryReminder30Day";
import { render14DayDeliveryReminderSms, render14DayDeliveryReminderEmail } from "../lib/notifications/deliveryReminder14Day";
import { automationNoteRecord } from "../lib/notifications/deliveryAutomationNoteCopy";
import { validateRequestedDeliveryDateEligibility } from "../lib/notifications/deliveryDateEligibility";
import { deliveryAddressGroupingKey } from "../lib/notifications/deliveryNotificationGrouping";

type Row = Record<string, unknown>;
const day = (value: string) => calendarDeliveryDate(value);
const now = new Date("2029-11-30T18:00:00Z");
const contact = { contactId: "contact", firstName: "James", lastName: "Conte", displayName: "James Conte", companyName: null,
  email: "james@example.invalid", phone1: "+18015550100", phone2: null };
const address = { addressLine1: "1 Test St", city: "Salt Lake City", state: "UT", postalCode: "84101" };
function match(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true;
    if (key === "OR") return (value as Row[]).some(filter => match(row, filter));
    const actual = row[key] ?? null;
    if (value instanceof Date) return actual instanceof Date && +value === +actual;
    if (value && typeof value === "object") {
      const filter = value as Row;
      if ("in" in filter) return (filter.in as unknown[]).includes(actual);
      if ("not" in filter) return actual !== filter.not;
      if ("gte" in filter) return +(actual as Date) >= +(filter.gte as Date);
      return match(actual as Row, filter);
    }
    return actual === value;
  });
}

function fixture(count = 1) {
  const orders = Array.from({ length: count }, (_, i) => ({ id: `order-${i}`, orderType: "SO", orderNumber: `SO${i}`,
    originalConfirmedDeliveryDate: null as Date | null, originalDeliveryConfirmedAt: null as Date | null,
    originalDeliveryConfirmationId: null as string | null, confirmVia: null, contactId: "contact", contact,
    address, internalLifecycleStatus: "ACTIVE", status: "Open" }));
  const confirmations: Row[] = orders.map((order, i) => ({ id: `confirmation-${i}`, orderId: order.id,
    orderType: "SO", orderNumber: order.orderNumber, deliveryGroupId: `delivery-${i}`, notificationEventId: `event-${i}`,
    deliveryDate: day("2030-01-31"), status: "PENDING", confirmedAt: null, requestedNewDateAt: null,
    linkToken: `token-${i}`, contactId: "contact", contact, linkExpiresAt: null, linkExpiredAt: null,
    notificationEvent: { id: `event-${i}`, createdAt: now, sentAt: now }, order,
    createdAt: now, updatedAt: now, orderDeliveryGroup: { id: `delivery-${i}`, isActive: true, deliveryDate: day("2030-01-31"), order } }));
  const state = { orders, confirmations, inbound: [] as Row[], notes: [] as Row[], alerts: [] as Row[], jobs: 0,
    failQueue: false, failAnchor: false, failNote: false, failGroupClaim: false };
  const group = { id: "group", linkToken: "group-token", intervalType: "DAY_42", deliveryDate: day("2030-01-31"),
    responseAt: null, responseAction: null, contactId: "contact", addressKey: deliveryAddressGroupingKey(address),
    attempts: [{ status: "SUBMITTED", recipient: contact.phone1 }],
    members: confirmations.map(c => ({ deliveryConfirmationId: c.id, notificationEvent: { id: c.notificationEventId,
      orderId: c.orderId, orderType: c.orderType, orderNumber: c.orderNumber, contactId: "contact", deliveryGroupId: c.deliveryGroupId,
      order: c.order, orderDeliveryGroup: { isActive: true, deliveryDate: c.deliveryDate,
        deliveryGroupLines: [{ lineNbr: 1, deliveryDate: c.deliveryDate, orderLine: { requestedOn: c.deliveryDate } }] } } })) };
  const update = (rows: Row[], where: Row, data: Row) => {
    const found = rows.filter(row => match(row, where));
    for (const row of found) for (const [key, value] of Object.entries(data)) if (value !== undefined) row[key] = value;
    return { count: found.length };
  };
  let tail = Promise.resolve();
  const client = {
    async $transaction<T>(run: (tx: unknown) => Promise<T>) {
      let unlock!: () => void;
      const previous = tail; tail = new Promise<void>(resolve => { unlock = resolve; }); await previous;
      const before = structuredClone({ orders: state.orders, confirmations: state.confirmations, notes: state.notes, alerts: state.alerts, group });
      try { return await run(client); }
      catch (error) {
        state.orders.splice(0, state.orders.length, ...before.orders);
        state.confirmations.splice(0, state.confirmations.length, ...before.confirmations);
        state.notes.splice(0, state.notes.length, ...before.notes);
        state.alerts.splice(0, state.alerts.length, ...before.alerts);
        Object.assign(group, before.group);
        throw error;
      } finally { unlock(); }
    },
    order: {
      async findUniqueOrThrow({ where }: { where: Row }) { const row = state.orders.find(row => match(row, where)); assert.ok(row); return structuredClone(row); },
      async updateMany({ where, data }: { where: Row; data: Row }) {
        if (state.failAnchor) throw new Error("anchor unavailable"); return update(state.orders, where, data);
      },
    },
    deliveryAutomationNote: { async upsert({ where, create }: { where: Row; create: Row }) {
      if (state.failNote) throw new Error("note storage unavailable");
      const existing = state.notes.find(row => match(row, where));
      if (existing) return existing;
      state.notes.push(structuredClone(create)); return create;
    } },
    internalNotificationEvent: { async upsert({ create }: { create: Row }) {
      const row = { id: `alert-${state.alerts.length}`, ...create }; state.alerts.push(row); return row;
    } },
    deliveryConfirmation: {
      async findUnique({ where }: { where: Row }) { return structuredClone(state.confirmations.find(row => match(row, where)) ?? null); },
      async findFirst({ where }: { where: Row }) {
        return structuredClone(state.confirmations.filter(row => match(row, where))
          .sort((a, b) => +(a.confirmedAt as Date) - +(b.confirmedAt as Date) || String(a.id).localeCompare(String(b.id)))[0] ?? null);
      },
      async findMany({ where }: { where: Row }) { return structuredClone(state.confirmations.filter(row => match(row, where))); },
      async updateMany({ where, data }: { where: Row; data: Row }) {
        if (state.failGroupClaim && typeof where.id === "object") return { count: 0 };
        return update(state.confirmations, where, data);
      },
      async update({ where, data }: { where: Row; data: Row }) { update(state.confirmations, where, data); return state.confirmations.find(row => match(row, where)); },
    },
    deliveryNotificationGroup: {
      async findUnique() { return structuredClone(group); },
      async findMany() { return count > 1 ? [structuredClone(group)] : []; },
      async updateMany({ where, data }: { where: Row; data: Row }) { return update([group], where, data); },
    },
    twilioInboundMessage: {
      async findUnique({ where }: { where: Row }) { return state.inbound.find(row => match(row, where)) ?? null; },
      async create({ data }: { data: Row }) { const row = { id: `inbound-${state.inbound.length}`, ...data }; state.inbound.push(row); return row; },
      async update({ where, data }: { where: Row; data: Row }) { update(state.inbound, where, data); return state.inbound.find(row => match(row, where)); },
    },
    smsOptOut: { async findMany() { return []; } },
    contact: { async findMany() { return [contact]; } },
    orderDeliveryGroupLine: { async findMany() { return [{ lineNbr: 1 }]; } },
  } as unknown as PrismaClient;
  const queueOptions = { baseUrl: "https://queue.invalid", token: "isolated-test", fetchImpl: async () => {
    state.jobs++; if (state.failQueue) throw new Error("queue unavailable");
    return new Response(JSON.stringify({ jobId: `job-${state.jobs}` }), { status: 202 });
  } };
  return { state, client, group, queueOptions };
}

async function main() {
  // No dotenv, real database, provider, or ERP access in this validator (including optional analytics hooks).
  let unexpectedNetwork = 0;
  Object.defineProperty(Socket.prototype, "connect", { value: () => { unexpectedNetwork++; throw new Error("Sockets forbidden in policy validation"); } });
  globalThis.fetch = async () => { unexpectedNetwork++; throw new Error("Network forbidden in policy validation"); };
  (globalThis as unknown as { prisma: unknown }).prisma = { async $transaction() { throw new Error("No analytics database in isolated validation"); } };
  const { confirmDeliveryFromWebpage } = await import("../lib/notifications/confirmDeliveryFromWebpage");
  const { respondToNotificationGroup } = await import("../lib/notifications/deliveryNotificationGroupCustomer");
  const { handleTwilioInboundSms } = await import("../lib/notifications/handleTwilioInboundSms");
  const { buildDeliveryConfirmationAttributeWritebackPayload } = await import("../lib/notifications/deliveryConfirmationAttributeWritebackQueue");
  const { buildDeliveryRequestedDateWritebackPayload } = await import("../lib/notifications/deliveryRequestedDateWritebackQueue");
  const checks: string[] = [];
  const check = async (name: string, test: () => void | Promise<void>) => { await test(); checks.push(name); };
  const web = (f: ReturnType<typeof fixture>, token = "token-0") => confirmDeliveryFromWebpage({ linkToken: token,
    prismaClient: f.client, now, refreshCurrentState: async () => {}, queueOptions: f.queueOptions });
  const ports = (f: ReturnType<typeof fixture>) => ({ refresh: async () => {}, confirm: async (input: Parameters<typeof buildDeliveryConfirmationAttributeWritebackPayload>[0]) => {
    f.state.jobs++; if (f.state.failQueue) throw new Error("queue unavailable");
    return { jobId: `group-job-${f.state.jobs}`, payload: buildDeliveryConfirmationAttributeWritebackPayload(input) };
  } });
  const sms = (f: ReturnType<typeof fixture>, sid = "sms-1") => handleTwilioInboundSms({ payload: { From: contact.phone1, To: "+18015550199", Body: "Y", MessageSid: sid },
    prismaClient: f.client, now, queueOptions: f.queueOptions, groupResponsePorts: ports(f) });

  for (const [original, expected] of [["2030-01-17", "2030-02-17"], ["2030-01-31", "2030-02-28"], ["2028-01-31", "2028-02-29"],
    ["2028-02-29", "2028-03-29"], ["2030-03-31", "2030-04-30"], ["2030-12-31", "2031-01-31"]]) {
    await check(`calendar month ${original} -> ${expected}`, () => assert.equal(originalDeliveryRequiredBy(original).toISOString().slice(0, 10), expected));
  }
  await check("invalid dates rejected, UTC date-only formatting ignores Denver/DST offsets", () => {
    for (const invalid of ["2030-02-30", "bad-date", ""]) assert.throws(() => originalDeliveryRequiredBy(invalid));
    assert.ok(originalDeliveryPolicyMessage(day("2030-01-31")).includes("January 31, 2030"));
    assert.ok(originalDeliveryPolicyMessage().includes("originally requested"));
    assert.ok(!/\d{4}/.test(originalDeliveryPolicyMessage()));
  });
  await check("single webpage confirmation captures delivery date, not response date; duplicate is inert", async () => {
    const f = fixture(); assert.equal((await web(f)).outcome, "confirmed");
    assert.equal(f.state.orders[0].originalConfirmedDeliveryDate?.toISOString().slice(0, 10), "2030-01-31");
    assert.equal(f.state.orders[0].originalDeliveryConfirmedAt?.toISOString(), now.toISOString());
    assert.equal((await web(f)).outcome, "already_final"); assert.equal(f.state.jobs, 1);
    assert.equal(f.state.notes.length, 1); assert.ok(String(f.state.notes[0].note).includes("James Conte confirmed delivery"));
  });
  await check("concurrent webpage responses claim once", async () => {
    const f = fixture(); const results = await Promise.all([web(f), web(f)]);
    assert.equal(results.filter(r => r.outcome === "confirmed").length, 1); assert.equal(f.state.jobs, 1);
  });
  await check("later reconfirmation preserves original anchor and required-by date", async () => {
    const f = fixture(); await web(f);
    f.state.confirmations.push({ ...f.state.confirmations[0], id: "later", linkToken: "later", deliveryDate: day("2030-05-31"), confirmedAt: null, status: "PENDING",
      orderDeliveryGroup: { id: "delivery-0", isActive: true, deliveryDate: day("2030-05-31"), order: f.state.orders[0] } });
    assert.equal((await web(f, "later")).outcome, "confirmed");
    assert.equal(f.state.orders[0].originalConfirmedDeliveryDate?.toISOString().slice(0, 10), "2030-01-31");
  });
  await check("retained earlier confirmation seeds original; ERP markers alone never do", async () => {
    const f = fixture(); f.state.confirmations.push({ ...f.state.confirmations[0], id: "older", deliveryDate: day("2029-10-17"), confirmedAt: day("2029-09-01"), status: "CONFIRMED" });
    await web(f); assert.equal(f.state.orders[0].originalDeliveryConfirmationId, "older");
    assert.equal(f.state.orders[0].originalConfirmedDeliveryDate?.toISOString().slice(0, 10), "2029-10-17");
    const external = fixture(); (external.state.orders[0] as Row).confirmVia = "PHONE";
    assert.equal((await web(external)).outcome, "already_confirmed_in_acumatica");
    assert.equal(external.state.orders[0].originalConfirmedDeliveryDate, null);
  });
  await check("anchor storage failure rolls back confirmation and queues nothing", async () => {
    const f = fixture(); f.state.failAnchor = true; await assert.rejects(web(f), /anchor unavailable/);
    assert.equal(f.state.confirmations[0].confirmedAt, null); assert.equal(f.state.confirmations[0].status, "PENDING"); assert.equal(f.state.jobs, 0);
  });
  await check("Queue failure keeps accepted response and original date for recovery", async () => {
    const f = fixture(); f.state.failQueue = true; const result = await web(f);
    assert.equal(result.outcome, "confirmed"); assert.ok(f.state.orders[0].originalConfirmedDeliveryDate);
    assert.equal(f.state.confirmations[0].confirmationWritebackStatus, "enqueue_failed");
    assert.equal(f.state.notes.length, 1, "Note is durable even when Queue is unavailable");
  });
  await check("local note storage failure rolls back response, anchor and note together", async () => {
    const f = fixture(); f.state.failNote = true; await assert.rejects(web(f), /note storage unavailable/);
    assert.equal(f.state.confirmations[0].status, "PENDING"); assert.equal(f.state.orders[0].originalConfirmedDeliveryDate, null);
    assert.equal(f.state.notes.length, 0); assert.equal(f.state.jobs, 0);
  });
  await check("single SMS Y captures anchor; acknowledgment has dates and one final STOP footer", async () => {
    const f = fixture(); const result = await sms(f);
    assert.equal(result.matchStatus, "MATCHED"); assert.equal(f.state.jobs, 1);
    assert.ok(result.responseMessage?.includes("January 31, 2030")); assert.ok(result.responseMessage?.includes("February 28, 2030"));
    assert.equal(result.responseMessage?.match(/Reply STOP to opt out\./g)?.length, 1);
    assert.ok(result.responseMessage?.endsWith("Reply STOP to opt out."));
    assert.equal((await sms(f)).duplicate, true); assert.equal(f.state.jobs, 1);
  });
  await check("web/SMS race preserves one accepted response and one ERP enqueue", async () => {
    const f = fixture(); await Promise.all([web(f), sms(f)]); assert.equal(f.state.jobs, 1); assert.ok(f.state.orders[0].originalConfirmedDeliveryDate);
  });
  await check("group confirmation captures each order and preserves a member's older anchor", async () => {
    const f = fixture(2); f.state.orders[1].originalConfirmedDeliveryDate = day("2029-12-17");
    const result = await respondToNotificationGroup({ client: f.client, token: "group-token", action: "CONFIRM", source: "WEBPAGE", now, ports: ports(f) });
    assert.equal(result.outcome, "recorded"); assert.equal(f.state.jobs, 2);
    assert.equal(result.originalDates.length, 2);
    assert.equal(f.state.notes.length, 2);
    assert.equal(f.state.orders[1].originalConfirmedDeliveryDate.toISOString().slice(0, 10), "2029-12-17");
    assert.ok(originalDeliveryGroupPolicyMessage(result.originalDates).includes("Order SO1:"));
    assert.equal((await respondToNotificationGroup({ client: f.client, token: "group-token", action: "CONFIRM", source: "SMS", now, ports: ports(f) })).outcome, "already_recorded");
    assert.equal(f.state.jobs, 2);
  });
  await check("group SMS confirmation acknowledgment includes policy", async () => {
    const f = fixture(2); const result = await sms(f);
    assert.equal(result.matchStatus, "MATCHED"); assert.equal(f.state.jobs, 2);
    assert.ok(result.responseMessage?.includes("February 28, 2030"));
    assert.equal(result.responseMessage?.match(/Reply STOP to opt out\./g)?.length, 1);
  });
  await check("group partial claim rolls back, no anchor/ERP jobs", async () => {
    const f = fixture(2); f.state.failGroupClaim = true;
    await assert.rejects(respondToNotificationGroup({ client: f.client, token: "group-token", action: "CONFIRM", source: "WEBPAGE", now, ports: ports(f) }), /changed_during/);
    assert.ok(f.state.confirmations.every(c => c.status === "PENDING")); assert.ok(f.state.orders.every(o => !o.originalConfirmedDeliveryDate));
    assert.equal(f.group.responseAt, null); assert.equal(f.state.jobs, 0);
  });
  await check("stale links never capture an original date", async () => {
    const f = fixture(); (f.state.confirmations[0].orderDeliveryGroup as Row).isActive = false;
    assert.equal((await web(f)).outcome, "stale"); assert.equal(f.state.orders[0].originalConfirmedDeliveryDate, null);
  });
  for (const knownOriginal of [false, true]) await check(`real group date-request path allows dates beyond advisory month (known=${knownOriginal})`, async () => {
    const f = fixture(2);
    if (knownOriginal) for (const order of f.state.orders) order.originalConfirmedDeliveryDate = day("2029-12-17");
    const result = await respondToNotificationGroup({ client: f.client, token: "group-token", action: "REQUEST_DATE",
      requestedDate: "2030-05-07", source: "WEBPAGE", now, ports: { ...ports(f), requestDate: async input => {
        f.state.jobs++; assert.equal(calendarDeliveryDate(input.requestedDeliveryDate).toISOString().slice(0, 10), "2030-05-07");
        return { jobId: `date-${f.state.jobs}`, payload: buildDeliveryRequestedDateWritebackPayload(input) };
      } } });
    assert.equal(result.outcome, "recorded"); assert.equal(f.state.jobs, 2); assert.equal(f.state.alerts.length, 2);
    assert.equal(f.state.notes.length, 0, "Date requests do not create confirmation notes or anchors");
    assert.ok(f.state.orders.every(order => knownOriginal ? order.originalConfirmedDeliveryDate?.toISOString().startsWith("2029-12-17") : order.originalConfirmedDeliveryDate === null));
  });
  for (const paymentDue of [true, false]) for (const original of [null, day("2030-01-31")]) {
    await check(`30/14 text, plain email and HTML policy (payment=${paymentDue}, known=${!!original})`, () => {
      const params = { orderNumber: "SO123", contactName: "James", buyerGroup: "Appliance", jobName: "Example Job", jobAddress: "1 Test St",
        deliveryDate: day("2030-03-07"), detailsLink: "https://example.invalid/details", paymentDue, amountDueNowRounded: "125.00",
        originalDeliveryPolicy: originalDeliveryPolicyMessage(original) };
      for (const render of [render30DayDeliveryReminderSms, render14DayDeliveryReminderSms]) {
        const text = render(params); assert.ok(text.includes(params.originalDeliveryPolicy)); assert.ok(text.endsWith("Reply STOP to opt out."));
      }
      for (const render of [render30DayDeliveryReminderEmail, render14DayDeliveryReminderEmail]) {
        const email = render(params); assert.ok(email.body.includes(params.originalDeliveryPolicy)); assert.ok(email.htmlBody.includes(params.originalDeliveryPolicy));
      }
      const catchUp = render30DayDeliveryReminderEmail({ ...params, originalDeliveryPolicy: undefined });
      assert.ok(!catchUp.body.includes("30 days")); assert.ok(!catchUp.htmlBody.includes("30 days"));
    });
  }
  await check("notes include contact, original date and computed required-by; no enforcement sentence", () => {
    const note = automationNoteRecord({ sourceKey: "response:c:confirmed", orderType: "SO", orderNumber: "SO123", interval: "42", action: "CUSTOMER_CONFIRMED",
      contactName: "James Conte", occurredAt: now, detail: "Confirmed", confirmationPolicy: { deliveryDate: day("2030-03-07"), originalConfirmedDeliveryDate: day("2030-01-31") } }).note;
    assert.equal(note, "Automation: James Conte confirmed delivery for March 7, 2030. Original confirmed delivery date: January 31, 2030. Delivery required by February 28, 2030.");
    assert.ok(!/Subsequent|extend/i.test(note));
  });
  await check("advisory date never becomes a date-change restriction", () => {
    const result = validateRequestedDeliveryDateEligibility({ requestedDate: day("2030-05-07"), currentDeliveryDate: day("2030-01-31"), address });
    assert.equal(result.allowed, true);
    const component = readFileSync("app/confirm/[token]/DeliveryConfirmationActions.tsx", "utf8");
    assert.ok(component.includes("props.confirmationPolicyMessage")); assert.ok(!/\bmax=/.test(component));
    const dispatcher = readFileSync("lib/notifications/deliveryNotificationDispatcher.ts", "utf8");
    const catchUp = dispatcher.slice(dispatcher.indexOf('event.intervalType === NotificationIntervalType.DAY_12 ||'));
    assert.ok(!catchUp.includes("originalDeliveryPolicy:"));
    const importer = readFileSync("lib/erp/importSalesOrders.ts", "utf8");
    assert.ok(!importer.includes("originalConfirmedDeliveryDate:"), "ERP refresh cannot overwrite protected original date");
  });
  await check("grouped copy never merges different original dates into one deadline", () => {
    const result = originalDeliveryGroupPolicyMessage([{ orderNumber: "SO1", originalConfirmedDeliveryDate: day("2030-01-17") },
      { orderNumber: "PL2", originalConfirmedDeliveryDate: day("2030-01-31") }]);
    assert.ok(result.includes("Order SO1:") && result.includes("Order PL2:"));
    assert.ok(result.includes("February 17, 2030") && result.includes("February 28, 2030"));
  });
  await check("capture helper leaves existing anchors untouched without querying retained history", async () => {
    const f = fixture(); f.state.orders[0].originalConfirmedDeliveryDate = day("2029-10-17");
    f.client.deliveryConfirmation.findFirst = (() => { throw new Error("Existing anchor must not query history"); }) as never;
    const result = await captureOriginalConfirmedDeliveryDate(f.client, { orderId: "order-0", confirmationId: "c", deliveryDate: day("2030-03-07"), confirmedAt: now });
    assert.equal(result.toISOString().slice(0, 10), "2029-10-17");
  });
  assert.equal(unexpectedNetwork, 0);
  console.log(JSON.stringify({ ok: true, checks: checks.length, scenarios: checks, liveSends: 0, erpOperations: 0, databaseConnections: 0 }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
