import assert from "node:assert/strict";
import { Socket } from "node:net";
import { notificationLaunchBlockReason, erpNotificationLaunchBlockReason,
  NOTIFICATION_TURN_IN_DATE_CUTOFF } from "../lib/notifications/notificationLaunchEligibility";

process.env.DATABASE_URL = "postgresql://validation:validation@127.0.0.1:1/validation";
Object.defineProperty(Socket.prototype, "connect", { value: () => { throw Error("Validation forbids sockets"); } });
globalThis.fetch = async () => { throw Error("Unmocked HTTP forbidden"); };

const blocked = "turn_in_date_before_soft_launch";
const unknown = "turn_in_date_missing_or_invalid";
const provider = { sendSms: async () => { throw Error("Provider forbidden"); },
  sendEmail: async () => { throw Error("Provider forbidden"); } };
const noWrites = new Proxy({}, { get: () => () => { throw Error("Unexpected database write or lookup"); } });
const optOuts = { smsOptOut: { findMany: async () => [] }, emailOptOut: { findMany: async () => [] } };
const db = { ...optOuts, orderThankYouEvent: { findUnique: async () => null } };
(globalThis as unknown as { prisma: unknown }).prisma = db;
let checks = 0;

async function main() {
  assert.equal(NOTIFICATION_TURN_IN_DATE_CUTOFF, "2026-12-21");
  for (const [date, reason] of [
    ["2026-12-20", blocked], ["2026-12-21", null], ["2026-12-22", null],
    [new Date("2026-12-21T00:00:00Z"), null], ["2026-12-21T00:00:00+14:00", null],
    ["2026-12-20T23:59:59-12:00", blocked], [null, unknown], [undefined, unknown], ["", unknown],
    ["invalid", unknown], [new Date("invalid"), unknown], ["2026-02-30", unknown],
    ["2026-13-21", unknown], [0, unknown], ["2026-12-21junk", unknown],
  ] as const) {
    assert.equal(notificationLaunchBlockReason(date), reason);
    assert.equal(erpNotificationLaunchBlockReason({ Date: { value: date } }), reason);
    checks += 2;
  }
  assert.equal(erpNotificationLaunchBlockReason({ CreatedDateTime: "2026-12-22", RequestedOn: "2027-02-01" }), unknown);

  const general = (await import("../lib/notifications/createDeliveryReminderEvents")).createDeliveryReminderEvents;
  const creators = [
    ...[180, 90, 60].map(days => ({ days, run: general })),
    { days: 42, run: (await import("../lib/notifications/create42DayDeliveryConfirmationEvents")).create42DayDeliveryConfirmationEvents },
    { days: 30, run: (await import("../lib/notifications/create30DayDeliveryReminderEvents")).create30DayDeliveryReminderEvents },
    { days: 14, run: (await import("../lib/notifications/create14DayDeliveryReminderEvents")).create14DayDeliveryReminderEvents },
    { days: 12, run: (await import("../lib/notifications/create12DayDeliveryPaymentRequestEvents")).create12DayDeliveryPaymentRequestEvents },
    { days: 10, run: (await import("../lib/notifications/create10DayDeliveryPaymentRequestEvents")).create10DayDeliveryPaymentRequestEvents },
    { days: 8, run: (await import("../lib/notifications/create8DayPaymentEnforcementEvents")).create8DayPaymentEnforcementEvents },
    { days: 2, run: (await import("../lib/notifications/create2DayDeliveryReminderEvents")).create2DayDeliveryReminderEvents },
  ];
  for (const { days, run } of creators) {
    for (const turnInDate of ["2026-12-20", null]) {
      const client = { ...optOuts, orderDeliveryGroup: { findMany: async (query: unknown) => {
        assert.match(JSON.stringify(query), /"turnInDate":true/);
        return [{ id: "group", orderId: "order", orderType: "SO", orderNumber: "FIXTURE", deliveryDate: new Date("2027-02-01"),
          order: { id: "order", orderType: "SO", orderNumber: "FIXTURE", turnInDate, salespersonNumber: null, lines: [] } }];
      } }, notificationEvent: noWrites, deliveryOrderHoldAction: noWrites, deliveryGroupTenDayConfirmation: noWrites };
      const result = await run({ dryRun: false, runDate: "2026-12-21", freshImport: false,
        intervalType: `DAY_${days}`, intervalDays: days, prismaClient: client,
        getSalespersonContactMap: async () => new Map(),
        importSalesOrders: async () => ({ errors: [], successfullyRefreshedOrders: [] }) } as never);
      assert.equal(result.skippedReasons[turnInDate ? blocked : unknown], 1, `interval ${days}`);
      checks++;
    }
  }

  const dispatcher = await import("../lib/notifications/deliveryNotificationDispatcher");
  const noResponse = await import("../lib/notifications/deliveryConfirmationNoResponse");
  const internal = await import("../lib/notifications/internalNotificationDispatcher");
  const now = new Date(Date.now() - 10_000), date = new Date("2027-02-01T00:00:00Z");
  const contact = { contactId: "123", smsOptIn: true, emailOptIn: true, phone1: "+18015550101", email: "fixture@example.test",
    smsOptOuts: [], emailOptOuts: [] };
  const makeEvent = (id: string, turnInDate: string | null) => ({ id, orderId: id, orderType: "SO", orderNumber: id,
    deliveryGroupId: id, deliveryDate: date, intervalType: "DAY_180", actionType: "DELIVERY_REMINDER", dedupeKey: id,
    selectedChannel: "SMS", status: "SCHEDULED", contactId: "123", contact, attempts: [], deliveryConfirmations: [],
    order: { id, orderType: "SO", orderNumber: id, turnInDate, contactId: "123", contact, lines: [],
      primaryContactFetchSucceeded: true, lastSyncedAt: now, status: "Open", internalLifecycleStatus: "ACTIVE",
      customerDescription: "Example Customer", address: { addressLine1: "123 Main", city: "Salt Lake City", state: "UT", postalCode: "84101" } },
    orderDeliveryGroup: { id, deliveryDate: date, isActive: true, status: "ACTIVE",
      deliveryGroupLines: [{ deliveryDate: date, orderLine: { requestedOn: date } }] } });
  for (const turnInDate of ["2026-12-20", null, "2026-12-21", "2026-12-22"]) {
    const event = makeEvent("FIXTURE", turnInDate);
    const client = { ...optOuts, notificationEvent: { findMany: async () => [event] } };
    const result = await dispatcher.dispatchDeliveryNotifications({ send: false, testRunId: "soft-launch", now, provider, prismaClient: client } as never);
    const reason = notificationLaunchBlockReason(turnInDate);
    assert.equal(result.reports[0].outcome, reason ? "skipped" : "previewed", JSON.stringify(result.reports));
    if (reason) assert.equal(result.reports[0].reason, reason);
    checks++;
    if (reason) {
      for (const days of [41, 40, 39]) {
        const runDate = new Date(date); runDate.setUTCDate(runDate.getUTCDate() - days);
        const decision = noResponse.chooseDeliveryConfirmationNoResponseAction({ runDate,
          candidate: { ...event, status: "PENDING", linkToken: "fixture", orderDeliveryGroup: { ...event.orderDeliveryGroup, order: event.order } },
          touchHistory: { initial: {}, reminder1: {}, reminder2: {} } } as never);
        assert.equal(decision.reason, reason); checks++;
      }
      const internalResult = await internal.dispatchInternalNotifications({ eventIds: ["internal"], purposes: ["DELIVERY_CONFIRMATION_NO_RESPONSE"],
        client: { internalNotificationEvent: { findMany: async () => [{ ...event, id: "internal", updatedAt: now,
          recipientEmail: "fixture@example.test", subject: "MLD | Test", bodyPreview: "Test" }], updateMany: async () => ({ count: 1 }) } }, provider } as never);
      assert.equal(internalResult.reports[0].reason, reason); checks++;
    }
  }
  const events = [makeEvent("NEW", "2026-12-21"), makeEvent("OLD", "2026-12-20")];
  const freshImport = { required: true, performed: true, targetDate: "2027-02-01", globalFailed: false,
    importResult: { successfullyRefreshedOrders: events.map(event => ({ orderType: "SO", orderNumber: event.orderNumber })) },
    successfulOrderLookup: { keys: ["SO:NEW", "SO:OLD"], orderNumbers: ["NEW", "OLD"] }, failedOrderLookup: { keys: [], orderNumbers: [] } };
  await assert.rejects(dispatcher.dispatchGroupedDeliveryNotifications({ send: false, testRunId: "soft-launch", now, provider,
    prismaClient: { ...optOuts, notificationEvent: { findMany: async () => events } },
    currentRunEventIds: ["NEW", "OLD"], freshImport, runStartedAt: now } as never), /turn_in_date_before_soft_launch/);
  checks++;
  events[1].order.turnInDate = "2026-12-21";
  const groupedPreview = await dispatcher.dispatchGroupedDeliveryNotifications({ send: false, testRunId: "soft-launch", now, provider,
    prismaClient: { ...optOuts, notificationEvent: { findMany: async () => events } },
    currentRunEventIds: ["NEW", "OLD"], freshImport, runStartedAt: now } as never);
  assert.equal(groupedPreview.reports[0].outcome, "previewed"); checks++;

  const { evaluateAndRecordDeliveryTenDayConfirmation } = await import("../lib/notifications/deliveryTenDayConfirmation");
  for (const turnInDate of ["2026-12-20", null]) {
    const result = await evaluateAndRecordDeliveryTenDayConfirmation({ dryRun: false, sourceInterval: "DAY_14",
      deliveryGroup: { id: "group", orderId: "order", orderType: "SO", orderNumber: "FIXTURE", deliveryDate: date,
        order: { id: "order", orderType: "SO", orderNumber: "FIXTURE", turnInDate, acumaticaOneWeekConfirmed: false } },
      payment: { paymentStatus: "CLEARED", amountDueNowRounded: "0.00", paymentTerms: "NET 30" },
      prismaClient: { deliveryGroupTenDayConfirmation: noWrites }, enqueueWriteback: async () => { throw Error("Writeback forbidden"); } } as never);
    assert.equal(result.reason, notificationLaunchBlockReason(turnInDate)); assert.equal(result.wouldWrite, false); checks++;
  }

  process.env.MLD_QUEUE_BASE_URL = "https://queue.invalid";
  process.env.MLD_QUEUE_TOKEN = "fixture";
  let shipVia = "DELIVERY SLC", erpDate: unknown = "2026-12-20";
  globalThis.fetch = async (input) => {
    const url = new URL(String(input)); assert.equal(url.hostname, "queue.invalid");
    if (url.pathname === "/api/erp/jobs/reports/thank-you") return Response.json({ jobId: "fixture-report" });
    assert.equal(url.pathname, "/api/erp/jobs/fixture-report");
    return Response.json({ status: "succeeded", result: { rows: [{ OrderType: "SO", OrderNbr: "FIXTURE", Status: "Open", ShipVia: shipVia, AttributeTHANKYOU: false }] } });
  };
  const { QueueErpClient } = await import("../lib/erp/queueErpClient");
  QueueErpClient.prototype.fetchDeliverySalesOrderByOrderNumber = async () => [{ OrderType: { value: "SO" },
    OrderNbr: { value: "FIXTURE" }, Date: { value: erpDate }, ContactID: { value: "123" } }];
  QueueErpClient.prototype.fetchDeliveryContactByContactId = async () => [{ ContactID: { value: "123" },
    Email: { value: "fixture@example.test" }, custom: { Contact: { AttributeCONEMAIL: { value: "Opt-In" } } } }];
  const { runOrderThankYou } = await import("../lib/notifications/orderThankYou");
  for (shipVia of ["DELIVERY SLC", "WILL CALL SL"]) {
    for (erpDate of ["2026-12-20", null, "2026-12-21"]) {
      const result = await runOrderThankYou({ send: false, orderType: "SO", orderNumber: "FIXTURE", provider });
      const reason = notificationLaunchBlockReason(erpDate);
      if (reason) assert.equal(result.skipReasons[reason], 1, JSON.stringify(result));
      else assert.equal(result.reports[0].outcome, "previewed", JSON.stringify(result));
      assert.equal(result.attemptsCreated, 0); checks++;
    }
  }
  const { runOrderComplete } = await import("../lib/notifications/orderComplete");
  const completionNow = new Date("2026-12-21T19:00:00Z");
  for (erpDate of ["2026-12-20", null, "2026-12-21"]) {
    const result = await runOrderComplete({ send: false, launchAt: "2026-12-21T00:00:00Z", now: completionNow }, {
      clock: () => completionNow, discover: async () => ({ jobId: "fixture", complete: true,
        candidates: [{ orderType: "SO", orderNumber: "FIXTURE", completedAt: "2026-12-21T18:00:00Z" }] }),
      store: { exists: async () => false, claim: async () => { throw Error("Claim forbidden"); } },
      erp: { fetchDeliverySalesOrderByOrderNumber: async () => [{ OrderType: { value: "SO" }, OrderNbr: { value: "FIXTURE" },
        Status: { value: "Completed" }, Date: { value: erpDate }, ContactID: { value: "123" } }],
        fetchDeliveryContactByContactId: async () => [{ ContactID: { value: "123" }, Status: { value: "Active" },
          Email: { value: "fixture@example.test" }, custom: { Contact: { AttributeCONEMAIL: { value: "Opt-In" } } } }] },
      loadOptOuts: async () => ({ activeSmsOptOutPhones: [], activeEmailOptOutEmails: [] }), provider,
    } as never);
    const reason = notificationLaunchBlockReason(erpDate);
    assert.equal(result.results[0].outcome, reason ? "skipped" : "previewed");
    if (reason) assert.equal(result.results[0].reason, reason); checks++;
  }
  console.log(JSON.stringify({ ok: true, checks, cutoff: NOTIFICATION_TURN_IN_DATE_CUTOFF,
    liveProviderCalls: 0, liveErpCalls: 0, liveQueueCalls: 0, databaseWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
