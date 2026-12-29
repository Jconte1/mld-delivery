import assert from "node:assert/strict";
import { Socket } from "node:net";

process.env.DATABASE_URL = "postgresql://validation:validation@127.0.0.1:1/validation";
process.env.DELIVERY_APP_BASE_URL = "https://delivery.example.invalid/delivery";
Object.defineProperty(Socket.prototype, "connect", {
  value: () => { throw new Error("Validation forbids sockets"); },
});
globalThis.fetch = async () => { throw new Error("Validation forbids HTTP"); };

async function main() {
  const { dispatchDeliveryNotifications, dispatchGroupedDeliveryNotifications } =
    await import("../lib/notifications/deliveryNotificationDispatcher");
  const { prepareFreshDeliveryIntervalImport } = await import("../lib/notifications/freshDeliveryIntervalImport");
  const date = new Date("2026-12-30T00:00:00Z");
  const runStartedAt = new Date(Date.now() - 1000);
  const contact = { contactId: "fixture-contact", firstName: "Fixture", lastName: "Customer",
    phone1: "2025550123", phone2: null, email: "fixture@example.invalid",
    smsOptIn: true, emailOptIn: true, smsOptOuts: [], emailOptOuts: [] };
  const event = (index: number) => ({
    id: `event-${index}`, orderId: `order-${index}`, deliveryGroupId: `group-${index}`,
    orderType: "SO", orderNumber: `FIXTURE-${index}`, contactId: contact.contactId,
    contact: { ...contact }, recipientContactRole: "PRIMARY", intervalType: "DAY_2",
    actionType: "DELIVERY_REMINDER", status: "SCHEDULED", selectedChannel: "SMS",
    deliveryDate: date, dedupeKey: `fixture-${index}`, attempts: [],
    detailsLink: { token: `fixture-token-${index}` }, deliveryConfirmations: [],
    order: { id: `order-${index}`, orderType: "SO", orderNumber: `FIXTURE-${index}`,
      contactId: contact.contactId, contact: { ...contact }, deliveryContactId: null,
      deliveryContactSyncStatus: "missing", primaryContactFetchSucceeded: true,
      status: "Shipping", internalLifecycleStatus: "ACTIVE", confirmVia: "Phone",
      confirmWith: "Fixture Customer", acumaticaOneWeekConfirmed: true as boolean | null,
      turnInDate: new Date("2026-12-23T00:00:00Z"), lastSyncedAt: new Date(),
      buyerGroup: "Appliances", customerDescription: "Fixture Customer", locationId: "MAIN",
      salespersonNumber: null, lines: [{ warehouseId: "SALT LAKE APPLIANCES" }],
      address: { addressLine1: "1 Test Street", city: "Salt Lake City", state: "UT",
        postalCode: "84101", country: "US" } },
    orderDeliveryGroup: { id: `group-${index}`, isActive: true, status: "Shipping", deliveryDate: date,
      deliveryGroupLines: [{ deliveryDate: date, orderLine: { requestedOn: date, itemType: "F" } }] },
  });
  let events = [event(1)];
  let suppressed = false;
  let providerCalls = 0;
  let writeCalls = 0;
  const denied = async () => { writeCalls++; throw new Error("Unexpected database write"); };
  const client = {
    notificationEvent: { findMany: async () => events, create: denied, update: denied, updateMany: denied },
    smsOptOut: { findMany: async () => suppressed ? [{ phone: contact.phone1 }] : [] },
    emailOptOut: { findMany: async () => suppressed ? [{ email: contact.email }] : [] },
  };
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test" };
  const options = { prismaClient: client as never, testRunId: "two-day-erp-validation", env,
    provider: { sendSms: async () => { providerCalls++; throw new Error("Unexpected provider call"); },
      sendEmail: async () => { providerCalls++; throw new Error("Unexpected provider call"); } } };
  const preview = () => dispatchDeliveryNotifications(options);
  assert.equal((await preview()).reports[0].outcome, "previewed", "manual ERP confirmation needs no local clearance");
  for (const confirmed of [false, null]) {
    events[0].order.acumaticaOneWeekConfirmed = confirmed;
    assert.equal((await preview()).reports[0].reason, "one_week_confirmation_missing");
  }
  events[0].order.acumaticaOneWeekConfirmed = true;
  suppressed = true;
  assert.equal((await preview()).reports[0].selectedChannel, null, "ERP true cannot override opt-out suppression");
  suppressed = false;
  events[0].order.primaryContactFetchSucceeded = false;
  assert.equal((await preview()).reports[0].reason, "primary_contact_unavailable");
  events[0].order.primaryContactFetchSucceeded = true;
  events[0].status = "SENT";
  assert.equal((await preview()).reports[0].reason, "event_already_sent");
  events = [event(1), event(2)];
  const freshImport = await prepareFreshDeliveryIntervalImport({
    targetDeliveryDate: date, dryRun: false,
    importSalesOrders: async () => ({ requestedOn: date.toISOString(), failedOrders: 0, errors: [],
      successfullyRefreshedOrders: events.map(row => ({ orderType: row.orderType, orderNumber: row.orderNumber })) }) as never,
  });
  const groupPreview = () => dispatchGroupedDeliveryNotifications({ ...options,
    currentRunEventIds: events.map(row => row.id), runStartedAt, freshImport });
  assert.equal((await groupPreview()).reports[0].outcome, "previewed");
  events[1].order.acumaticaOneWeekConfirmed = false;
  await assert.rejects(groupPreview(), /one_week_confirmation_missing/, "one unchecked member blocks the shared send");
  events[1].order.acumaticaOneWeekConfirmed = true;
  events[1].order.lastSyncedAt = new Date(runStartedAt.getTime() - 1000);
  await assert.rejects(groupPreview(), /grouped_fresh_import_not_verified/);
  assert.equal(providerCalls, 0);
  assert.equal(writeCalls, 0);
  console.log("2-day ERP dispatch passed: individual/grouped ERP confirmation, missing/revoked confirmation, opt-outs, contact freshness, duplicate sends and stale imports. Zero network, provider calls or database writes.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
