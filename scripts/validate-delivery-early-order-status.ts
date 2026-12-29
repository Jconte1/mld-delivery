import assert from "node:assert/strict";
import { Socket } from "node:net";

let networkCalls = 0;
let databaseCalls = 0;
process.env.DATABASE_URL = "postgresql://validation:validation@127.0.0.1:1/validation";
globalThis.fetch = async () => { networkCalls++; throw new Error("HTTP forbidden during validation"); };
Object.defineProperty(Socket.prototype, "connect", {
  value: () => { networkCalls++; throw new Error("Sockets forbidden during validation"); },
});
const denyDatabase = async () => { databaseCalls++; throw new Error("Database access forbidden during validation"); };
Object.assign(globalThis, { prisma: { $transaction: denyDatabase, order: { updateMany: denyDatabase } } });

async function main() {
  const { AcumaticaClient, DEFAULT_ALLOWED_STATUSES, allowedDeliveryOrderStatuses, isEligibleDeliveryOrderStatus } =
    await import("../lib/acumatica/client/acumaticaClient");
  const { importSalesOrdersForLineRequestedOn: importOrders } = await import("../lib/erp/importSalesOrders");
  const { classifyExecutionResult } = await import("../lib/notifications/executionOutcome");
  const { prepareFreshDeliveryIntervalImport, isFreshImportNotRefreshedOrder } =
    await import("../lib/notifications/freshDeliveryIntervalImport");
  const { withExplicitDeliveryOrders } = await import("../lib/notifications/explicitDeliveryRun");
  const { NOTIFICATION_TURN_IN_DATE_CUTOFF } = await import("../lib/notifications/notificationLaunchEligibility");
  const cases: string[] = [];
  const statuses = ["Open", "Awaiting Payment", "Back Order", "On Hold but Approved", "Shipping"];
  assert.deepEqual(DEFAULT_ALLOWED_STATUSES, statuses);
  assert.deepEqual(allowedDeliveryOrderStatuses([...statuses, "Completed", "Canceled", "Cancelled"]), statuses);
  assert.deepEqual(allowedDeliveryOrderStatuses([" open ", "on  hold but approved"]), ["Open", "On Hold but Approved"]);
  for (const status of ["Completed", "Canceled", "Cancelled", "Pending Approval", "On Hold", "Rejected", "", null, undefined]) {
    assert.equal(isEligibleDeliveryOrderStatus(status), false, String(status));
  }
  cases.push("only the five approved active statuses qualify; unknown and terminal statuses do not");

  const queries: URL[] = [];
  const client = Object.create(AcumaticaClient.prototype) as InstanceType<typeof AcumaticaClient>;
  Object.assign(client, { request: async (url: string) => { queries.push(new URL(url, "https://erp.example.invalid")); return []; } });
  await client.fetchQualifyingSalesOrdersByLineRequestedOn("2027-06-22");
  const filter = queries[0].searchParams.get("$filter")!;
  for (const status of statuses) assert.ok(filter.includes(`Status eq '${status}'`));
  assert.doesNotMatch(filter, /Completed|Canceled|Cancelled/);
  assert.match(filter, /LineRequestedOn eq/);
  assert.match(filter, /OrderType ne 'AF'/);
  assert.match(filter, /ShipVia eq 'DELIVERY SLC'/);
  assert.ok(filter.includes(`Date ge datetimeoffset'${NOTIFICATION_TURN_IN_DATE_CUTOFF}T00:00:00+14:00'`));
  assert.ok(queries[0].searchParams.get("$select")!.split(",").includes("Date"));
  const discoveryLowerBound = Date.parse(/Date ge datetimeoffset'([^']+)'/.exec(filter)![1]);
  for (const date of ["2026-12-21T00:00:00+14:00", "2026-12-21T00:00:00Z", "2026-12-21T00:00:00-07:00", "2026-12-21T00:00:00-12:00"]) {
    assert.ok(Date.parse(date) >= discoveryLowerBound, `server prefilter must retain eligible ERP calendar day ${date}`);
  }
  await client.fetchQualifyingSalesOrdersByLineRequestedOn("2027-06-22", { allowedStatuses: ["Open", "Canceled"] });
  assert.match(queries[1].searchParams.get("$filter")!, /Status eq 'Open'/);
  assert.doesNotMatch(queries[1].searchParams.get("$filter")!, /Canceled/);
  for (const allowedStatuses of [[], ["Completed"], ["Canceled", "Cancelled"], ["unknown"]]) {
    assert.deepEqual(await client.fetchQualifyingSalesOrdersByLineRequestedOn("2027-06-22", { allowedStatuses }), []);
  }
  assert.equal(queries.length, 2, "an empty or disallowed-only selection cannot become an unfiltered ERP request");
  cases.push("direct discovery sends active-status filters and cannot widen them with old or custom overrides");

  const v = (value: unknown) => ({ value });
  const row = (number: string, status?: string) => ({ OrderType: v(number.startsWith("PL") ? "PL" : "SO"), OrderNbr: v(number), ...(status === undefined ? {} : { Status: v(status) }) });
  const blockedDetails = (number: string, status: string | null) => Object.defineProperties(row(number), {
    Status: { value: v(status), enumerable: true },
    ContactID: { get: () => { throw new Error("ContactID read before status exclusion"); } },
    Details: { get: () => { throw new Error("Details read before status exclusion"); } },
    Date: { get: () => { throw new Error("Launch date read before status exclusion"); } },
  });
  let discovery: unknown[] = [];
  let full: unknown[] = [];
  let fullReads = 0;
  let contactReads = 0;
  const erpClient = {
    fetchQualifyingSalesOrdersByLineRequestedOn: async () => discovery,
    fetchDeliverySalesOrderByOrderNumber: async () => { fullReads++; return full; },
    fetchDeliveryContactByContactId: async () => { contactReads++; throw new Error("Unexpected contact read"); },
  };
  const run = (options: Omit<Parameters<typeof importOrders>[1], "erpClient"> = {}) =>
    importOrders("2027-06-22", { ...options, erpClient });
  const assertExcluded = (result: Awaited<ReturnType<typeof run>>, expected = 1, reason = "ineligible_order_status") => {
    assert.equal(result.skippedOrders, expected);
    assert.equal(result.failedOrders, 0);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.successfullyRefreshedOrders, []);
    assert.equal(result.excludedOrders?.length, expected);
    assert.ok(result.excludedOrders?.every(order => order.reason === reason));
    assert.equal(classifyExecutionResult({ ok: true, candidateCount: 0, importSummary: result }, "NOTIFICATION_SUBMISSION").businessOutcome, "SUCCEEDED");
  };
  discovery = ["PL02882", "PL02756", "SO39628"].flatMap(number => [row(number, "Canceled"), row(number, "Canceled")]);
  assertExcluded(await run(), 3);
  assert.equal(fullReads, 0);
  cases.push("the three cancelled 180-day orders and duplicate line rows are excluded without full-order or contact fetches");

  for (const status of ["Completed", "Canceled", "Cancelled", "Pending Approval", "On Hold", "Rejected"]) {
    discovery = [row("STATUS-TEST", status)];
    assertExcluded(await run({ orderLookups: [{ orderType: "SO", orderNumber: "STATUS-TEST" }], includeUnqualifiedOrderLookups: true }));
  }
  assert.equal(fullReads, 0);
  cases.push("explicit lookup inclusion cannot reintroduce an already excluded discovery order");

  const datedRow = (number: string, date: unknown) => ({ ...row(number, "Open"), Date: v(date) });
  discovery = [["PL02882", "2026-08-17T00:00:00-06:00"], ["PL02756", "2026-05-15T00:00:00-06:00"],
    ["SO39628", "2026-05-12T00:00:00-06:00"]].flatMap(([number, date]) => [datedRow(number, date), datedRow(number, date)]);
  assertExcluded(await run(), 3, "turn_in_date_before_soft_launch");
  assert.equal(fullReads, 0, "old orders are rejected before full-order reads even when their status is active");
  cases.push("the three original Turn In Dates independently exclude active orders without full-order or contact reads");

  for (const date of ["2026-12-20", "2026-12-20T23:59:59-07:00", "2026-12-20T23:59:59-12:00", "2026-12-20T23:59:59Z"]) {
    discovery = [datedRow("STATUS-TEST", date)];
    assertExcluded(await run({ orderLookups: [{ orderType: "SO", orderNumber: "STATUS-TEST" }], includeUnqualifiedOrderLookups: true }),
      1, "turn_in_date_before_soft_launch");
  }
  for (const date of [null, undefined, "", "not-a-date", "2026-02-30", "2026-13-01"]) {
    discovery = [datedRow("STATUS-TEST", date)];
    assertExcluded(await run(), 1, "turn_in_date_missing_or_invalid");
  }
  assert.equal(fullReads, 0);
  cases.push("pre-cutoff calendar days and exposed missing/invalid dates are normal discovery exclusions; explicit inclusion cannot bypass them");

  for (const status of ["Completed", "Canceled", "Cancelled", " open-not-real ", "", null]) {
    discovery = [row("STATUS-TEST", "Open")];
    full = [blockedDetails("STATUS-TEST", status)];
    assertExcluded(await run());
  }
  cases.push("changed or unverified full-order status is excluded before touching contact, items or launch date");

  discovery = [];
  full = [blockedDetails("STATUS-TEST", "Canceled")];
  assertExcluded(await withExplicitDeliveryOrders([{ orderType: "SO", orderNumber: "STATUS-TEST" }], () => run()));
  cases.push("demo/scoped imports still require an eligible freshly returned order status");

  const dateBlockedDetails = (date: unknown) => Object.defineProperties(datedRow("STATUS-TEST", date), {
    ContactID: { get: () => { throw new Error("ContactID read before launch exclusion"); } },
    Details: { get: () => { throw new Error("Details read before launch exclusion"); } },
  });
  for (const date of ["2026-05-15T00:00:00-06:00", null, "2026-02-30"]) {
    discovery = [datedRow("STATUS-TEST", "2026-12-21")];
    full = [dateBlockedDetails(date)];
    assertExcluded(await run(), 1, date === "2026-05-15T00:00:00-06:00" ? "turn_in_date_before_soft_launch" : "turn_in_date_missing_or_invalid");
  }
  full = [dateBlockedDetails("2026-05-15T00:00:00-06:00")];
  discovery = [];
  assertExcluded(await withExplicitDeliveryOrders([{ orderType: "SO", orderNumber: "STATUS-TEST" }], () => run()), 1, "turn_in_date_before_soft_launch");
  discovery = [row("STATUS-TEST", "Open")];
  assertExcluded(await run(), 1, "turn_in_date_before_soft_launch");
  cases.push("full-order date recheck rejects changed dates, explicit demos and legacy discovery responses before reading contact/items");

  for (const date of ["2026-12-21", "2026-12-21T00:00:00+14:00", "2026-12-21T00:00:00-07:00", "2026-12-22"]) {
    discovery = [datedRow("STATUS-TEST", date)];
    full = [{ ...datedRow("STATUS-TEST", date), Details: [] }];
    const validDate = await run();
    assert.equal(validDate.excludedOrders?.length, 0);
    assert.match(validDate.errors[0]?.reason ?? "", /missing required ContactID/);
  }
  cases.push("December 21 is inclusive and later Turn In Dates continue into the existing eligibility checks");

  const readsBeforeDateMix = fullReads;
  discovery = [datedRow("OLD-TEST", "2026-05-15"), datedRow("STATUS-TEST", "2026-12-21")];
  full = [{ ...datedRow("STATUS-TEST", "2026-12-21"), Details: [] }];
  const mixedDates = await run();
  assert.equal(fullReads - readsBeforeDateMix, 1);
  assert.equal(mixedDates.excludedOrders?.length, 1);
  assert.equal(mixedDates.excludedOrders?.[0].orderNumber, "OLD-TEST");
  assert.equal(mixedDates.errors.length, 1);
  cases.push("mixed discovery fetches only the current order, not earlier Turn In Dates");

  const readsBeforeMixed = fullReads;
  discovery = [row("CANCELLED-TEST", "Canceled"), row("COMPLETED-TEST", "Completed"), row("STATUS-TEST", "Open")];
  full = [{ ...row("STATUS-TEST", "Open"), Date: v("2026-12-21"), Details: [] }];
  const mixed = await run();
  assert.equal(fullReads - readsBeforeMixed, 1);
  assert.equal(mixed.excludedOrders?.length, 2);
  assert.equal(mixed.errors.length, 1);
  assert.match(mixed.errors[0].reason, /missing required ContactID/);
  cases.push("mixed discovery fetches only the active order; its genuine validation errors are retained");

  for (const status of [...statuses, " open ", "on  hold BUT approved"]) {
    discovery = [row("STATUS-TEST")];
    full = [{ ...row("STATUS-TEST", status), Date: v("2026-12-21"), Details: [] }];
    const result = await run();
    assert.equal(result.excludedOrders?.length, 0, status);
    assert.match(result.errors[0]?.reason ?? "", /missing required ContactID/, status);
  }
  cases.push("missing discovery status is verified on full read; approved active statuses still reach normal contact validation");

  discovery = [row("STATUS-TEST", "Open")];
  full = [{ ...row("STATUS-TEST", "Open"), Date: v("2026-12-21") }];
  const invalidItems = await run();
  assert.equal(invalidItems.failedOrders, 1);
  assert.match(invalidItems.errors[0]?.reason ?? "", /Details collection/);
  assert.equal(classifyExecutionResult({ ok: true, candidateCount: 0, importSummary: invalidItems }, "NOTIFICATION_SUBMISSION").businessOutcome, "FAILED");
  cases.push("genuine item-contract failures on active orders remain failures, not routine status exclusions");

  discovery = [row("STATUS-TEST", "Completed")];
  const fresh = await prepareFreshDeliveryIntervalImport({ targetDeliveryDate: "2027-06-22", dryRun: false,
    importSalesOrders: async () => run() });
  assert.equal(fresh.globalFailed, false);
  assert.equal(fresh.perOrderFailed, false);
  assert.equal(isFreshImportNotRefreshedOrder({ freshImport: fresh, orderType: "SO", orderNumber: "STATUS-TEST" }), true);
  cases.push("a skipped terminal order is not refreshed and cannot reuse stale local eligibility");
  discovery = [datedRow("STATUS-TEST", "2026-05-15")];
  const oldDateFresh = await prepareFreshDeliveryIntervalImport({ targetDeliveryDate: "2027-06-22", dryRun: false,
    importSalesOrders: async () => run() });
  assert.equal(oldDateFresh.globalFailed, false);
  assert.equal(oldDateFresh.perOrderFailed, false);
  assert.equal(isFreshImportNotRefreshedOrder({ freshImport: oldDateFresh, orderType: "SO", orderNumber: "STATUS-TEST" }), true);
  cases.push("date exclusions cannot authorize reuse of an older stored order as freshly eligible");
  assert.equal(contactReads, 0);
  assert.equal(databaseCalls, 0);
  assert.equal(networkCalls, 0);
  console.log(JSON.stringify({ ok: true, cases, contactReads, databaseCalls, networkCalls, liveOperations: 0 }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
