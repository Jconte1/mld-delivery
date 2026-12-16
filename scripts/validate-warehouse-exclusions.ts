import "./validation-network-guard.cjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { EXCLUDED_NOTIFICATION_WAREHOUSES, EXCLUDED_WAREHOUSE_REASON, excludedNotificationWarehouses,
  orderNotificationWarehouseBlock, erpOrderNotificationWarehouseBlock } from "../lib/notifications/warehouseEligibility";
import { summarizeDeliveryGroupReadiness, getDeliveryGroupReadiness } from "../lib/delivery-readiness/orderLineReadiness";
import { evaluateDeliveryGroupPayment } from "../lib/delivery-payment/deliveryGroupPayment";

async function main() {
  process.env.DATABASE_URL = "postgresql://validation:validation@127.0.0.1:1/validation";
  for (const warehouseId of EXCLUDED_NOTIFICATION_WAREHOUSES) {
    assert.equal(orderNotificationWarehouseBlock({ lines: [{ warehouseId }] }), EXCLUDED_WAREHOUSE_REASON);
    assert.equal(orderNotificationWarehouseBlock({ lines: [{ warehouseId: "BOISE WAREHOUSE" },
      { warehouseId: `  ${warehouseId.toLowerCase().replace(/ /g, "   ")}  ` }] }), EXCLUDED_WAREHOUSE_REASON);
    assert.equal(erpOrderNotificationWarehouseBlock({ Details: [{ WarehouseID: { value: warehouseId } }] }), EXCLUDED_WAREHOUSE_REASON);
    assert.equal(erpOrderNotificationWarehouseBlock({ Details: [{ WarehouseID: warehouseId }] }), EXCLUDED_WAREHOUSE_REASON);
  }
  assert.equal(orderNotificationWarehouseBlock({ lines: [{ warehouseId: "SALT LAKE SHOWROOM" }, { warehouseId: null }] }), null);
  assert.deepEqual(excludedNotificationWarehouses([{ warehouseId: "SOUTHWESTSRVC" }], []), [], "one centralized list controls re-enablement");
  const creators = [
    (await import("../lib/notifications/createDeliveryReminderEvents")).createDeliveryReminderEvents,
    (await import("../lib/notifications/create42DayDeliveryConfirmationEvents")).create42DayDeliveryConfirmationEvents,
    (await import("../lib/notifications/create30DayDeliveryReminderEvents")).create30DayDeliveryReminderEvents,
    (await import("../lib/notifications/create14DayDeliveryReminderEvents")).create14DayDeliveryReminderEvents,
    (await import("../lib/notifications/create12DayDeliveryPaymentRequestEvents")).create12DayDeliveryPaymentRequestEvents,
    (await import("../lib/notifications/create10DayDeliveryPaymentRequestEvents")).create10DayDeliveryPaymentRequestEvents,
    (await import("../lib/notifications/create8DayPaymentEnforcementEvents")).create8DayPaymentEnforcementEvents,
    (await import("../lib/notifications/create2DayDeliveryReminderEvents")).create2DayDeliveryReminderEvents,
  ];
  for (const warehouseId of EXCLUDED_NOTIFICATION_WAREHOUSES) {
    for (const creator of creators) {
      let selected = false;
      const client = { orderDeliveryGroup: { findMany: async (query: unknown) => {
        assert.match(JSON.stringify(query), /"lines":\{"select":\{"warehouseId":true\}\}/);
        selected = true;
        return [{ id: "group", orderId: "order", orderType: "SO", orderNumber: "TEST", deliveryDate: new Date("2027-01-26"),
          order: { id: "order", orderType: "SO", orderNumber: "TEST", salespersonNumber: null, lines: [{ warehouseId }] } }];
      } }, notificationEvent: new Proxy({}, { get: () => () => { throw Error("Excluded order must not create/recover/dispatch an event"); } }) };
      const result = await creator({ dryRun: true, runDate: "2026-12-15", freshImport: false, intervalType: "DAY_180", intervalDays: 180,
        prismaClient: client, getSalespersonContactMap: async () => new Map(),
        importSalesOrders: async () => ({ errors: [], successfullyRefreshedOrders: [] }) } as never);
      assert.ok(selected);
      assert.equal(result.skippedReasons[EXCLUDED_WAREHOUSE_REASON], 1, creator.name);
      assert.equal(result.deliveryGroupsSkippedIneligible, 1);
    }
  }
  const dispatcher = await import("../lib/notifications/deliveryNotificationDispatcher");
  const noResponse = await import("../lib/notifications/deliveryConfirmationNoResponse");
  const internal = await import("../lib/notifications/internalNotificationDispatcher");
  const provider = { sendSms: async () => { throw Error("Provider must not be called"); },
    sendEmail: async () => { throw Error("Provider must not be called"); } };
  for (const warehouseId of EXCLUDED_NOTIFICATION_WAREHOUSES) {
    const date = new Date("2027-01-26T00:00:00Z"), now = new Date(Date.now() - 10_000);
    const contact = { contactId: "test", smsOptIn: true, emailOptIn: true, phone1: "+18015550101", email: "test@example.test",
      smsOptOuts: [], emailOptOuts: [] };
    const order = { id: "order", orderType: "SO", orderNumber: "TEST", contactId: "test", contact,
      primaryContactFetchSucceeded: true, lastSyncedAt: now, lines: [{ warehouseId }], status: "Open", internalLifecycleStatus: "ACTIVE" };
    const event = { id: "event", orderId: "order", orderType: "SO", orderNumber: "TEST", deliveryGroupId: "group",
      deliveryDate: date, intervalType: "DAY_42", actionType: "DELIVERY_CONFIRMATION_REQUEST", dedupeKey: "initial",
      selectedChannel: "SMS", status: "SCHEDULED", contactId: "test", contact, order, attempts: [], deliveryConfirmations: [],
      orderDeliveryGroup: { id: "group", deliveryDate: date, isActive: true, deliveryGroupLines: [] } };
    const client = { notificationEvent: { findMany: async () => [event] } };
    const result = await dispatcher.dispatchDeliveryNotifications({ send: false, testRunId: "warehouse-validation", now, provider, prismaClient: client } as never);
    assert.equal(result.reports[0].reason, EXCLUDED_WAREHOUSE_REASON);
    const freshImport = { required: true, performed: true, targetDate: "2027-01-26", globalFailed: false,
      importResult: { successfullyRefreshedOrders: [{ orderType: "SO", orderNumber: "TEST" }] },
      successfulOrderLookup: { keys: ["SO:TEST"], orderNumbers: ["TEST"] }, failedOrderLookup: { keys: [], orderNumbers: [] } };
    await assert.rejects(dispatcher.dispatchGroupedDeliveryNotifications({ send: false, testRunId: "warehouse-validation", now, provider, prismaClient: client,
      currentRunEventIds: ["event"], freshImport, runStartedAt: now } as never), /excluded_notification_warehouse/);
    for (const day of [41, 40, 39]) {
      const runDate = new Date(date); runDate.setUTCDate(runDate.getUTCDate() - day);
      const decision = noResponse.chooseDeliveryConfirmationNoResponseAction({ runDate,
        candidate: { ...event, status: "PENDING", linkToken: "test", orderDeliveryGroup: { ...event.orderDeliveryGroup, order } },
        touchHistory: { initial: {}, reminder1: {}, reminder2: {} } } as never);
      assert.equal(decision.reason, EXCLUDED_WAREHOUSE_REASON);
    }
    const internalResult = await internal.dispatchInternalNotifications({ eventIds: ["internal"], purposes: ["DELIVERY_CONFIRMATION_NO_RESPONSE"],
      client: { internalNotificationEvent: { findMany: async () => [{ ...event, id: "internal", updatedAt: now,
        recipientEmail: "test@example.test", subject: "Test", bodyPreview: "Test" }], updateMany: async () => ({ count: 1 }) } }, provider } as never);
    assert.equal(internalResult.reports[0].reason, EXCLUDED_WAREHOUSE_REASON);
  }
  const line = { id: "line", lineNbr: 1, itemType: "F", itemClass: null, inventoryId: "MODEL", lineDescription: "Model", requestedOn: "2027-01-26",
    eta: null, taxCategory: null, orderQty: 1, openQty: 1, discountedUnitPrice: "100", warehouseId: "SALT LAKE SHOWROOM", allocations: [] };
  const oldMatches = new Set(["sharepoint_stock:MODEL", "sharepoint_stock_utah_wyoming:MODEL", "MODEL"]);
  const input = { orderDeliveryGroupId: "group", orderId: "order", orderType: "SO", orderNumber: "TEST",
    deliveryDate: "2027-01-26", lines: [line], externalStockReadyInventoryIds: oldMatches };
  assert.equal(summarizeDeliveryGroupReadiness(input).lines[0].externalStockReadinessMatched, false);
  const payment = evaluateDeliveryGroupPayment({ ...input, paymentTerms: "PP", unpaidBalance: "50", orderTotal: "100", taxTotal: "0", taxDetails: [] });
  assert.equal(payment.lines[0].externalStockReadinessMatched, false);
  assert.equal(payment.amountDueNowRounded, "50.00");
  await getDeliveryGroupReadiness("group", { orderDeliveryGroup: { findUnique: async () => ({ ...input,
    deliveryGroupLines: [{ orderLine: line }] }) } } as never);
  for (const file of ["lib/notifications/deliveryNotificationDispatcher.ts", "lib/notifications/deliveryConfirmationNoResponse.ts",
    "lib/notifications/internalNotificationDispatcher.ts"]) {
    const source = await readFile(file, "utf8");
    assert.ok(source.includes("notificationWarehouseLinesSelect") && source.includes("orderNotificationWarehouseBlock"), file);
  }
  for (const file of ["lib/notifications/orderThankYou.ts", "lib/notifications/orderComplete.ts"]) {
    assert.ok((await readFile(file, "utf8")).includes("erpOrderNotificationWarehouseBlock"), file);
  }
  const worker = await readFile("scripts/delivery-notification-worker.ts", "utf8");
  assert.doesNotMatch(worker, /sharepoint|stock.sync/i);
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert.ok(!Object.keys(pkg.scripts).some(name => name.includes("sharepoint-stock")));
  console.log("PASS: three warehouse exclusions, normalization, mixed orders, re-enablement, eight creator paths, single/group/internal dispatch, 41/40/39 decisions, retired stock overrides/lookups/schedules. Network blocked; no database/provider/ERP operations.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
