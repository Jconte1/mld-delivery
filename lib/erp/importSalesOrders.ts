import { erpNotificationLaunchBlockReason } from "../notifications/notificationLaunchEligibility";
import { normalizeSalesOrderItemType, salesOrderDetailContractError } from "./salesOrderImportContract";
import {
  mapAcumaticaContactOptIns,
  parseAcumaticaBoolean,
} from "@/lib/acumatica/contactOptInFields";
import {
  detectContactChanges,
  detectOrderAddressChanges,
  detectOrderChanges,
  detectOrderLineAllocationChanges,
  detectOrderLineChanges,
  detectOrderTotalChanges,
  type ErpChangeDetectionResult,
} from "@/lib/erp/detectErpChanges";
import { createErpClientFromEnv, type DeliveryErpClient } from "@/lib/erp/erpClient";
import {
  isDeliverableOrderLineItemType,
  syncOrderDeliveryGroupLineMemberships,
} from "@/lib/erp/orderDeliveryGroupLineMembership";
import { syncOrderDeliveryGroups } from "@/lib/erp/syncOrderDeliveryGroups";
import { persistOrderReadiness } from "@/lib/delivery-readiness/orderLineReadiness";
import { prisma } from "@/lib/prisma";
import { observeImportedSmsConsent } from "../notifications/smsConsentSync";
import { explicitDeliveryOrders, assertExplicitDeliveryOrders } from "../notifications/explicitDeliveryRun";
import { isEligibleDeliveryOrderStatus, isExcludedDeliveryOrderType } from "@/lib/acumatica/client/acumaticaClient";

export type ImportSalesOrdersResult = {
  excludedOrders?: Array<{ orderType: string | null; orderNumber: string; reason: string }>;
  deliveryContactWarnings?: Array<{ orderType: string; orderNumber: string; reason: string }>;
  requestedOn: string;
  qualifyingOrdersFetched: number;
  fullOrdersFetched: number;
  successfullyRefreshedOrders?: Array<{
    orderNumber: string;
    orderType: string;
  }>;
  contactsUpserted: number;
  ordersCreated: number;
  ordersUpdated: number;
  totalsUpserted: number;
  taxDetailsUpserted: number;
  linesUpserted: number;
  allocationsUpserted: number;
  addressesUpserted: number;
  deliveryGroupsUpserted: number;
  deliveryGroupLinesUpserted: number;
  deliveryGroupLinesCreated: number;
  deliveryGroupLinesReactivated: number;
  deliveryGroupLinesDeactivated: number;
  deliveryGroupLinesExcludedNonStock: number;
  deliveryGroupLinesExcludedService: number;
  deliveryGroupLinesExcludedUnknownItemType: number;
  deliveryGroupLinesExcludedMissingRequestedOn: number;
  deliveryGroupLinesExcludedMissingDeliveryGroup: number;
  changeEventsDetected: number;
  changeEventsCreated: number;
  changeEventsDeduped: number;
  skippedOrders: number;
  failedOrders: number;
  errors: Array<{
    orderNumber?: string;
    orderType?: string;
    reason: string;
  }>;
};

type ImportDeltas = Pick<
  ImportSalesOrdersResult,
  | "contactsUpserted"
  | "ordersCreated"
  | "ordersUpdated"
  | "totalsUpserted"
  | "taxDetailsUpserted"
  | "linesUpserted"
  | "allocationsUpserted"
  | "addressesUpserted"
  | "deliveryGroupsUpserted"
  | "deliveryGroupLinesUpserted"
  | "deliveryGroupLinesCreated"
  | "deliveryGroupLinesReactivated"
  | "deliveryGroupLinesDeactivated"
  | "deliveryGroupLinesExcludedNonStock"
  | "deliveryGroupLinesExcludedService"
  | "deliveryGroupLinesExcludedUnknownItemType"
  | "deliveryGroupLinesExcludedMissingRequestedOn"
  | "deliveryGroupLinesExcludedMissingDeliveryGroup"
  | "changeEventsDetected"
  | "changeEventsCreated"
  | "changeEventsDeduped"
>;

type ImportError = ImportSalesOrdersResult["errors"][number];

type OrderIdentity = {
  orderNumber: string;
  orderType: string | null;
};

export type ImportSalesOrderLookup = {
  orderNumber: string;
  orderType?: string | null;
};

export type ImportSalesOrdersForLineRequestedOnOptions = {
  erpClient?: DeliveryErpClient;
  orderLookups?: ImportSalesOrderLookup[];
  includeUnqualifiedOrderLookups?: boolean;
  explicitOrdersOnly?: boolean;
};

const DEFAULT_ERP_IMPORT_TRANSACTION_TIMEOUT_MS = 30_000;
const DELETE_CHUNK_SIZE = 500;

function allocationLookupKey(orderLineId: string, splitLineNbr: number) {
  return `${orderLineId}:${splitLineNbr}`;
}

function chunkValues<T>(values: T[], size: number) {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function getPositiveIntegerEnv(name: string, defaultValue: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid env var ${name}: expected a positive integer`);
  }

  return value;
}

function emptyResult(requestedOn: string): ImportSalesOrdersResult {
  return {
    requestedOn,
    qualifyingOrdersFetched: 0,
    fullOrdersFetched: 0,
    successfullyRefreshedOrders: [],
    contactsUpserted: 0,
    ordersCreated: 0,
    ordersUpdated: 0,
    totalsUpserted: 0,
    taxDetailsUpserted: 0,
    linesUpserted: 0,
    allocationsUpserted: 0,
    addressesUpserted: 0,
    deliveryGroupsUpserted: 0,
    deliveryGroupLinesUpserted: 0,
    deliveryGroupLinesCreated: 0,
    deliveryGroupLinesReactivated: 0,
    deliveryGroupLinesDeactivated: 0,
    deliveryGroupLinesExcludedNonStock: 0,
    deliveryGroupLinesExcludedService: 0,
    deliveryGroupLinesExcludedUnknownItemType: 0,
    deliveryGroupLinesExcludedMissingRequestedOn: 0,
    deliveryGroupLinesExcludedMissingDeliveryGroup: 0,
    changeEventsDetected: 0,
    changeEventsCreated: 0,
    changeEventsDeduped: 0,
    skippedOrders: 0,
    failedOrders: 0,
    excludedOrders: [],
    errors: [],
  };
}

function emptyDeltas(): ImportDeltas {
  return {
    contactsUpserted: 0,
    ordersCreated: 0,
    ordersUpdated: 0,
    totalsUpserted: 0,
    taxDetailsUpserted: 0,
    linesUpserted: 0,
    allocationsUpserted: 0,
    addressesUpserted: 0,
    deliveryGroupsUpserted: 0,
    deliveryGroupLinesUpserted: 0,
    deliveryGroupLinesCreated: 0,
    deliveryGroupLinesReactivated: 0,
    deliveryGroupLinesDeactivated: 0,
    deliveryGroupLinesExcludedNonStock: 0,
    deliveryGroupLinesExcludedService: 0,
    deliveryGroupLinesExcludedUnknownItemType: 0,
    deliveryGroupLinesExcludedMissingRequestedOn: 0,
    deliveryGroupLinesExcludedMissingDeliveryGroup: 0,
    changeEventsDetected: 0,
    changeEventsCreated: 0,
    changeEventsDeduped: 0,
  };
}

function addDeltas(result: ImportSalesOrdersResult, deltas: ImportDeltas) {
  result.contactsUpserted += deltas.contactsUpserted;
  result.ordersCreated += deltas.ordersCreated;
  result.ordersUpdated += deltas.ordersUpdated;
  result.totalsUpserted += deltas.totalsUpserted;
  result.taxDetailsUpserted += deltas.taxDetailsUpserted;
  result.linesUpserted += deltas.linesUpserted;
  result.allocationsUpserted += deltas.allocationsUpserted;
  result.addressesUpserted += deltas.addressesUpserted;
  result.deliveryGroupsUpserted += deltas.deliveryGroupsUpserted;
  result.deliveryGroupLinesUpserted += deltas.deliveryGroupLinesUpserted;
  result.deliveryGroupLinesCreated += deltas.deliveryGroupLinesCreated;
  result.deliveryGroupLinesReactivated += deltas.deliveryGroupLinesReactivated;
  result.deliveryGroupLinesDeactivated += deltas.deliveryGroupLinesDeactivated;
  result.deliveryGroupLinesExcludedNonStock += deltas.deliveryGroupLinesExcludedNonStock;
  result.deliveryGroupLinesExcludedService += deltas.deliveryGroupLinesExcludedService;
  result.deliveryGroupLinesExcludedUnknownItemType +=
    deltas.deliveryGroupLinesExcludedUnknownItemType;
  result.deliveryGroupLinesExcludedMissingRequestedOn +=
    deltas.deliveryGroupLinesExcludedMissingRequestedOn;
  result.deliveryGroupLinesExcludedMissingDeliveryGroup +=
    deltas.deliveryGroupLinesExcludedMissingDeliveryGroup;
  result.changeEventsDetected += deltas.changeEventsDetected;
  result.changeEventsCreated += deltas.changeEventsCreated;
  result.changeEventsDeduped += deltas.changeEventsDeduped;
}

function addChangeDeltas(deltas: ImportDeltas, changes: ErpChangeDetectionResult) {
  deltas.changeEventsDetected += changes.detected;
  deltas.changeEventsCreated += changes.created;
  deltas.changeEventsDeduped += changes.deduped;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function getField(record: unknown, key: string) {
  if (!isRecord(record)) return undefined;
  return record[key];
}

function getNestedField(record: unknown, keys: string[]) {
  let current = record;
  for (const key of keys) {
    current = getField(getValue(current), key);
  }
  return current;
}

function getValue(field: unknown): unknown {
  if (isRecord(field) && "value" in field) {
    return field.value ?? null;
  }
  return field ?? null;
}

function getString(field: unknown): string | null {
  const value = getValue(field);
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return null;
}

function getInteger(field: unknown): number | null {
  const value = getValue(field);
  if (typeof value === "number" && Number.isInteger(value)) return value;

  const stringValue = getString(value);
  if (!stringValue) return null;

  const parsed = Number(stringValue);
  return Number.isInteger(parsed) ? parsed : null;
}

function getDecimalValue(field: unknown): string | null {
  const value = getValue(field);

  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }

  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!trimmed) return null;

  const normalized = trimmed.replace(/,/g, "");
  return Number.isFinite(Number(normalized)) ? normalized : null;
}

function getBooleanValue(field: unknown): boolean | null {
  return parseAcumaticaBoolean(field);
}

function getArray(field: unknown): unknown[] {
  const value = getValue(field);
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.value)) return value.value;
  return [];
}

function getFirstRecord(field: unknown): Record<string, unknown> | null {
  const value = getValue(field);
  if (Array.isArray(value)) {
    return value.find(isRecord) ?? null;
  }
  return isRecord(value) ? value : null;
}

function dateFromKey(key: string) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function isValidDateKey(key: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && dateFromKey(key).toISOString().slice(0, 10) === key;
}

function dateKeyFromValue(value: unknown): string | null {
  const unwrapped = getValue(value);
  if (unwrapped instanceof Date) {
    const key = unwrapped.toISOString().slice(0, 10);
    return isValidDateKey(key) ? key : null;
  }

  if (typeof unwrapped === "string") {
    const trimmed = unwrapped.trim();
    if (!trimmed) return null;

    const dateOnlyMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dateOnlyMatch?.[1] && isValidDateKey(dateOnlyMatch[1])) {
      return dateOnlyMatch[1];
    }

    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      const key = parsed.toISOString().slice(0, 10);
      return isValidDateKey(key) ? key : null;
    }
  }

  if (typeof unwrapped === "number") {
    const parsed = new Date(unwrapped);
    if (!Number.isNaN(parsed.getTime())) {
      const key = parsed.toISOString().slice(0, 10);
      return isValidDateKey(key) ? key : null;
    }
  }

  return null;
}

function normalizeRequestedOn(value: Date | string) {
  const key = dateKeyFromValue(value);
  if (!key) {
    throw new Error(`Invalid requestedOn date: ${String(value)}`);
  }
  return key;
}

function getDateValue(field: unknown): Date | null {
  const key = dateKeyFromValue(field);
  return key ? dateFromKey(key) : null;
}

export function getOrderIdentity(row: unknown) {
  return {
    orderNumber: getString(getField(row, "OrderNbr")),
    orderType: getString(getField(row, "OrderType")),
  };
}

function firstString(...values: Array<string | null>) {
  return values.find((value) => value !== null) ?? null;
}

function firstStringField(record: unknown, keys: string[]) {
  return firstString(...keys.map((key) => getString(getField(record, key))));
}

function getBuyerGroup(fullOrder: unknown) {
  return firstString(
    getString(getNestedField(fullOrder, ["custom", "Document", "AttributeBUYERGROUP"])),
    firstStringField(fullOrder, [
      "BuyerGroup",
      "AttributeBUYERGROUP",
      "SOOrder_AttributeBUYERGROUP",
      "SOOrder.AttributeBUYERGROUP",
    ])
  );
}

function getConfirmVia(fullOrder: unknown) {
  return firstString(
    getString(getNestedField(fullOrder, ["custom", "Document", "AttributeCONFIRMVIA"])),
    firstStringField(fullOrder, [
      "ConfirmVia",
      "ConfirmedVia",
      "AttributeCONFIRMVIA",
      "SOOrder_AttributeCONFIRMVIA",
      "SOOrder.AttributeCONFIRMVIA",
    ])
  );
}

function getConfirmWith(fullOrder: unknown) {
  return firstString(
    getString(getNestedField(fullOrder, ["custom", "Document", "AttributeCONFIRMWTH"])),
    firstStringField(fullOrder, ["ConfirmWith", "ConfirmedWith", "AttributeCONFIRMWTH", "SOOrder_AttributeCONFIRMWTH", "SOOrder.AttributeCONFIRMWTH"])
  );
}

function getAcumaticaOneWeekConfirmed(fullOrder: unknown) {
  const customValue = getNestedField(fullOrder, ["custom", "Document", "AttributeONEWEEKCON"]);
  const parsedCustomValue = getBooleanValue(customValue);
  if (parsedCustomValue !== null) return parsedCustomValue;

  for (const key of [
    "OneWeekConfirmed",
    "AttributeONEWEEKCON",
    "SOOrder_AttributeONEWEEKCON",
    "SOOrder.AttributeONEWEEKCON",
  ]) {
    const parsed = getBooleanValue(getField(fullOrder, key));
    if (parsed !== null) return parsed;
  }

  return null;
}

export function getSalespersonNumber(fullOrder: unknown) {
  return firstString(
    firstStringField(fullOrder, ["SalespersonNumber", "SalesPersonNumber", "salespersonNumber"]),
    getString(getNestedField(fullOrder, ["custom", "Document", "AttributeSALESNEW"])),
    firstStringField(fullOrder, [
      "AttributeSALESNEW",
      "SOOrder_AttributeSALESNEW",
      "SOOrder.AttributeSALESNEW",
    ]),
    getString(getField(fullOrder, "DefaultSalesperson")),
    getString(getField(fullOrder, "DefaultSalesPerson")),
    firstStringField(fullOrder, ["SalespersonID", "SalesPersonID", "salespersonId"])
  );
}

function activeStatusFromContact(contact: unknown) {
  const status = getString(getField(contact, "Status"));
  if (status) return status;

  const active = getBooleanValue(getField(contact, "Active"));
  if (active === true) return "Active";
  if (active === false) return "Inactive";
  return null;
}

function findContactRow(rows: unknown[], contactId: string) {
  const matches = rows.filter((row) => getString(getField(row, "ContactID")) === contactId);
  return matches.length === 1 ? matches[0] : null;
}

function errorFor(
  reason: string,
  context: { orderNumber?: string | null; orderType?: string | null } = {}
): ImportError {
  return {
    ...(context.orderNumber ? { orderNumber: context.orderNumber } : {}),
    ...(context.orderType ? { orderType: context.orderType } : {}),
    reason,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function orderKey(orderType: string | null, orderNumber: string) {
  return `${orderType ?? ""}:${orderNumber}`;
}

function fullOrderMatchesLookup(row: unknown, lookup: OrderIdentity) {
  const identity = getOrderIdentity(row);
  if (identity.orderNumber !== lookup.orderNumber) return false;
  return !lookup.orderType || identity.orderType === lookup.orderType;
}

function matchesImportOrderFilter(
  identity: OrderIdentity,
  orderLookups: ImportSalesOrderLookup[] | undefined
) {
  if (!orderLookups || orderLookups.length === 0) return true;

  return orderLookups.some((lookup) => {
    if (lookup.orderNumber !== identity.orderNumber) return false;
    return !lookup.orderType || lookup.orderType === identity.orderType;
  });
}

export async function importSalesOrdersForLineRequestedOn(
  requestedOn: Date | string,
  options: ImportSalesOrdersForLineRequestedOnOptions = {}
): Promise<ImportSalesOrdersResult> {
  const requestedOnKey = normalizeRequestedOn(requestedOn);
  const result = emptyResult(requestedOnKey);
  const client = options.erpClient ?? createErpClientFromEnv();
  const transactionTimeoutMs = getPositiveIntegerEnv(
    "ERP_IMPORT_TRANSACTION_TIMEOUT_MS",
    DEFAULT_ERP_IMPORT_TRANSACTION_TIMEOUT_MS
  );

  const scope = explicitDeliveryOrders();
  const lookups = options.orderLookups ?? scope;
  const explicitOnly = options.explicitOrdersOnly || Boolean(scope);
  if (explicitOnly && (!lookups?.length || lookups.some(o => !o.orderType || !o.orderNumber))) {
    throw new Error("explicit_import_requires_order_type_and_number");
  }
  if (scope && lookups) assertExplicitDeliveryOrders(lookups);
  const qualifyingRows = explicitOnly ? [] : await client.fetchQualifyingSalesOrdersByLineRequestedOn(requestedOn);
  result.qualifyingOrdersFetched = qualifyingRows.length;

  const qualifyingOrders = new Map<string, OrderIdentity>();
  const discoveryExcludedOrders = new Set<string>();
  for (const row of qualifyingRows) {
    const identity = getOrderIdentity(row);
    if (!identity.orderNumber) {
      result.skippedOrders += 1;
      result.errors.push(
        errorFor("Step 1 qualifying SalesOrder is missing OrderNbr", {
          orderType: identity.orderType,
        })
      );
      continue;
    }

    const lookup = {
      orderNumber: identity.orderNumber,
      orderType: identity.orderType,
    };

    if (!matchesImportOrderFilter(lookup, options.orderLookups)) {
      continue;
    }

    const key = orderKey(lookup.orderType, lookup.orderNumber);
    const status = getString(getField(row, "Status"));
    const discoveryBlock = status && !isEligibleDeliveryOrderStatus(status)
      ? "ineligible_order_status"
      : row && typeof row === "object" && "Date" in row
        ? erpNotificationLaunchBlockReason(row) : null;
    if (discoveryBlock) {
      qualifyingOrders.delete(key);
      if (!discoveryExcludedOrders.has(key)) {
        discoveryExcludedOrders.add(key);
        result.skippedOrders += 1;
        result.excludedOrders!.push({ ...lookup, reason: discoveryBlock });
      }
      continue;
    }
    if (!discoveryExcludedOrders.has(key)) qualifyingOrders.set(key, lookup);
  }

  if (options.includeUnqualifiedOrderLookups || explicitOnly) {
    for (const lookup of lookups ?? []) {
      if (discoveryExcludedOrders.has(orderKey(lookup.orderType ?? null, lookup.orderNumber))) continue;
      qualifyingOrders.set(orderKey(lookup.orderType ?? null, lookup.orderNumber), {
        orderNumber: lookup.orderNumber,
        orderType: lookup.orderType ?? null,
      });
    }
  }

  const processedFullOrderKeys = new Set<string>();
  const contactFetchCache = new Map<string, Promise<unknown | null>>();

  function fetchContactForImport(contactId: string) {
    const cached = contactFetchCache.get(contactId);
    if (cached) return cached;

    const request = client
      .fetchDeliveryContactByContactId(contactId)
      .then((rows) => findContactRow(rows, contactId));
    contactFetchCache.set(contactId, request);
    return request;
  }

  for (const lookup of qualifyingOrders.values()) {
    let fullRows: unknown[];

    try {
      fullRows = await client.fetchDeliverySalesOrderByOrderNumber(
        lookup.orderNumber,
        lookup.orderType
      );
      result.fullOrdersFetched += fullRows.length;
    } catch (error) {
      result.failedOrders += 1;
      result.errors.push(
        errorFor(`Step 2 full SalesOrder fetch failed: ${errorMessage(error)}`, lookup)
      );
      continue;
    }

    const matchingRows = fullRows.filter((row) => fullOrderMatchesLookup(row, lookup));
    if (matchingRows.length === 0) {
      result.failedOrders += 1;
      result.errors.push(errorFor("Step 2 did not return a matching full SalesOrder", lookup));
      continue;
    }

    for (const fullOrder of matchingRows) {
      const identity = getOrderIdentity(fullOrder);

      if (!identity.orderNumber) {
        result.skippedOrders += 1;
        result.errors.push(
          errorFor("Full SalesOrder payload is missing OrderNbr", {
            orderType: identity.orderType,
          })
        );
        continue;
      }

      if (!identity.orderType) {
        result.skippedOrders += 1;
        result.errors.push(
          errorFor("Full SalesOrder payload is missing OrderType", {
            orderNumber: identity.orderNumber,
          })
        );
        continue;
      }

      if (!isEligibleDeliveryOrderStatus(getString(getField(fullOrder, "Status")))) {
        result.skippedOrders += 1;
        result.excludedOrders!.push({ orderType: identity.orderType, orderNumber: identity.orderNumber, reason: "ineligible_order_status" });
        continue;
      }

      if (isExcludedDeliveryOrderType(identity.orderType)) {
        result.skippedOrders += 1;
        result.excludedOrders!.push({ orderType: identity.orderType, orderNumber: identity.orderNumber, reason: "excluded_order_type" });
        continue;
      }

      const launchBlock = erpNotificationLaunchBlockReason(fullOrder);
      if (launchBlock) {
        result.skippedOrders += 1;
        result.excludedOrders!.push({ orderType: identity.orderType, orderNumber: identity.orderNumber, reason: launchBlock });
        continue;
      }

      const detailContractError = salesOrderDetailContractError(fullOrder);
      if (detailContractError) {
        result.failedOrders += 1;
        result.errors.push(errorFor(detailContractError, identity));
        continue;
      }

      const contactId = getString(getField(fullOrder, "ContactID"));
      if (!contactId) {
        result.skippedOrders += 1;
        result.errors.push(
          errorFor("Full SalesOrder payload is missing required ContactID", {
            orderNumber: identity.orderNumber,
            orderType: identity.orderType,
          })
        );
        continue;
      }

      const orderNumber = identity.orderNumber;
      const orderType = identity.orderType;
      const processedKey = orderKey(orderType, orderNumber);
      if (processedFullOrderKeys.has(processedKey)) {
        continue;
      }
      processedFullOrderKeys.add(processedKey);

      let contactRecord: unknown | null = null;
      try {
        contactRecord = await fetchContactForImport(contactId);
        if (!contactRecord) throw new Error("primary_contact_missing_or_ambiguous");
      } catch (error) {
        await prisma.order.updateMany({
          where: { orderType, orderNumber },
          data: { primaryContactFetchSucceeded: false },
        });
        result.failedOrders += 1;
        result.errors.push(
          errorFor(`Primary Contact fetch failed: ${errorMessage(error)}`, {
            orderNumber,
            orderType,
          })
        );
        continue;
      }

      const deliveryContactId = getString(getField(fullOrder, "DeliveryContact"));
      let deliveryContactRecord: unknown | null = null;
      let deliveryContactSyncStatus = Object.prototype.hasOwnProperty.call(fullOrder, "DeliveryContact") ? "missing" : "not_exposed";
      if (deliveryContactId) {
        try {
          deliveryContactRecord = deliveryContactId === contactId ? contactRecord : await fetchContactForImport(deliveryContactId);
          if (getString(getField(deliveryContactRecord, "ContactID")) !== deliveryContactId) deliveryContactRecord = null;
        } catch { /* Delivery-contact failure must not block primary-contact intervals. */ }
        deliveryContactSyncStatus = deliveryContactRecord ? "fetched" : "unavailable";
      }
      if (deliveryContactSyncStatus !== "fetched") {
        (result.deliveryContactWarnings ??= []).push({ orderType, orderNumber, reason: deliveryContactSyncStatus });
      }

      try {
        const transactionResult = await prisma.$transaction(
          async (tx) => {
            const importAt = new Date();
            const deltas = emptyDeltas();
            const errors: ImportError[] = [];

            const status = getString(getField(fullOrder, "Status"));
            const customerDescription = firstStringField(fullOrder, [
              "CustomerDescription",
              "CustomerName",
              "CustomerIDDescription",
              "CustomerID_Description",
            ]);
            const locationDescription = firstStringField(fullOrder, [
              "LocationDescription",
              "LocationName",
              "LocationIDDescription",
              "LocationID_Description",
            ]);
            const contactDisplayName = firstString(
              getString(getField(contactRecord, "DisplayName")),
              getString(getField(fullOrder, "ContactDisplayName")),
              getString(getField(fullOrder, "ContactName")),
              getString(getField(fullOrder, "DisplayName")),
              customerDescription
            );

            const existingContact = await tx.contact.findUnique({
              where: { contactId },
              select: {
                id: true,
                status: true,
                companyName: true,
                displayName: true,
                firstName: true,
                lastName: true,
                email: true,
                phone1: true,
                phone2: true,
                smsOptIn: true,
                emailOptIn: true,
                phoneCallOptIn: true,
              },
            });

            const importedOptIns = contactRecord
              ? mapAcumaticaContactOptIns(contactRecord)
              : null;
            const contactData = {
              status: firstString(
                activeStatusFromContact(contactRecord),
                getString(getField(fullOrder, "ContactStatus"))
              ),
              companyName: getString(getField(contactRecord, "CompanyName")),
              displayName: contactDisplayName,
              firstName: getString(getField(contactRecord, "FirstName")),
              lastName: getString(getField(contactRecord, "LastName")),
              email: getString(getField(contactRecord, "Email")),
              phone1: getString(getField(contactRecord, "Phone1")),
              phone2: getString(getField(contactRecord, "Phone2")),
              smsOptIn: importedOptIns?.smsOptIn ?? false,
              emailOptIn: importedOptIns?.emailOptIn ?? false,
              phoneCallOptIn: importedOptIns?.phoneCallOptIn ?? false,
              lastSyncedAt: importAt,
            };

            // A successful contact fetch is authoritative, including cleared recipients.
            const contactUpdateData = contactData;

            if (existingContact) {
              addChangeDeltas(
                deltas,
                await detectContactChanges(tx, {
                  existing: existingContact,
                  incoming: {
                    status: contactData.status ?? existingContact.status,
                    companyName: contactData.companyName ?? existingContact.companyName,
                    displayName: contactData.displayName ?? existingContact.displayName,
                    firstName: contactData.firstName,
                    lastName: contactData.lastName,
                    email: contactData.email,
                    phone1: contactData.phone1,
                    phone2: contactData.phone2,
                    smsOptIn: contactData.smsOptIn,
                    emailOptIn: contactData.emailOptIn,
                    phoneCallOptIn: contactData.phoneCallOptIn,
                  },
                  contactId,
                  entityId: existingContact.id,
                })
              );
            }

            await tx.contact.upsert({
              where: { contactId },
              create: {
                contactId,
                ...contactData,
              },
              update: contactUpdateData,
            });
            deltas.contactsUpserted += 1;

            if (deliveryContactId && deliveryContactId !== contactId) {
              const data = deliveryContactRecord ? {
                status: activeStatusFromContact(deliveryContactRecord),
                companyName: getString(getField(deliveryContactRecord, "CompanyName")),
                displayName: getString(getField(deliveryContactRecord, "DisplayName")),
                firstName: getString(getField(deliveryContactRecord, "FirstName")),
                lastName: getString(getField(deliveryContactRecord, "LastName")),
                email: getString(getField(deliveryContactRecord, "Email")),
                phone1: getString(getField(deliveryContactRecord, "Phone1")),
                phone2: getString(getField(deliveryContactRecord, "Phone2")),
                ...mapAcumaticaContactOptIns(deliveryContactRecord), lastSyncedAt: importAt,
              } : {};
              await tx.contact.upsert({ where: { contactId: deliveryContactId },
                create: { contactId: deliveryContactId, ...data }, update: data });
              deltas.contactsUpserted += 1;
            }

            const existingOrder = await tx.order.findUnique({
              where: {
                orderType_orderNumber: {
                  orderType,
                  orderNumber,
                },
              },
              select: {
                id: true,
                status: true,
                customerId: true,
                customerDescription: true,
                contactId: true,
                deliveryContactId: true,
                locationId: true,
                locationDescription: true,
                buyerGroup: true,
                confirmVia: true,
                acumaticaOneWeekConfirmed: true,
                salespersonNumber: true,
                shipVia: true,
              },
            });

            const orderData = {
              deliveryContactId,
              deliveryContactSyncStatus,
              primaryContactFetchSucceeded: Boolean(contactRecord),
              shipVia: getString(getField(fullOrder, "ShipVia")),
              status,
              headerRequestedOn: getDateValue(getField(fullOrder, "RequestedOn")),
              customerId: getString(getField(fullOrder, "CustomerID")),
              customerDescription,
              contactId,
              locationId: getString(getField(fullOrder, "LocationID")),
              locationDescription,
              buyerGroup: getBuyerGroup(fullOrder),
              confirmVia: getConfirmVia(fullOrder),
              confirmWith: getConfirmWith(fullOrder),
              acumaticaOneWeekConfirmed: getAcumaticaOneWeekConfirmed(fullOrder),
              salespersonNumber: getSalespersonNumber(fullOrder),
              turnInDate: getDateValue(getField(fullOrder, "Date")),
              noteId: getString(getField(fullOrder, "NoteID")),
              lastSyncedAt: importAt,
            };

            if (existingOrder) {
              addChangeDeltas(
                deltas,
                await detectOrderChanges(tx, {
                  existing: existingOrder,
                  incoming: orderData,
                  orderId: existingOrder.id,
                  orderType,
                  orderNumber,
                })
              );
            }

            const order = await tx.order.upsert({
              where: {
                orderType_orderNumber: {
                  orderType,
                  orderNumber,
                },
              },
              create: {
                orderType,
                orderNumber,
                ...orderData,
              },
              update: orderData,
            });

            if (existingOrder) {
              deltas.ordersUpdated += 1;
            } else {
              deltas.ordersCreated += 1;
            }

            const totals = getFirstRecord(getField(fullOrder, "Totals"));
            const totalData = {
              orderNumber,
              unpaidBalance: getDecimalValue(getField(totals, "UnpaidBalance")),
              orderTotal: firstString(
                getDecimalValue(getField(fullOrder, "OrderTotal")),
                getDecimalValue(getField(totals, "OrderTotal"))
              ),
              taxTotal: getDecimalValue(getField(totals, "TaxTotal")),
              lineTotalAmount: getDecimalValue(getField(totals, "LineTotalAmount")),
              unbilledAmount: getDecimalValue(getField(totals, "UnbilledAmount")),
              unbilledQty: getDecimalValue(getField(totals, "UnbilledQty")),
              paymentTerms: getString(getField(fullOrder, "Terms")),
              lastSyncedAt: importAt,
            };

            const existingTotal = await tx.orderTotal.findUnique({
              where: { orderId: order.id },
              select: {
                id: true,
                unpaidBalance: true,
                orderTotal: true,
                taxTotal: true,
                lineTotalAmount: true,
                unbilledAmount: true,
                unbilledQty: true,
                paymentTerms: true,
              },
            });

            if (existingTotal) {
              addChangeDeltas(
                deltas,
                await detectOrderTotalChanges(tx, {
                  existing: existingTotal,
                  incoming: totalData,
                  entityId: existingTotal.id,
                  orderId: order.id,
                  orderType,
                  orderNumber,
                })
              );
            }

            await tx.orderTotal.upsert({
              where: { orderId: order.id },
              create: {
                orderId: order.id,
                ...totalData,
              },
              update: totalData,
            });
            deltas.totalsUpserted += 1;

            const taxDetails = getArray(getField(fullOrder, "TaxDetails"));
            await tx.orderTaxDetail.deleteMany({
              where: { orderId: order.id },
            });
            if (taxDetails.length > 0) {
              const createdTaxDetails = await tx.orderTaxDetail.createMany({
                data: taxDetails.map((taxDetail) => ({
                  orderId: order.id,
                  orderType,
                  orderNumber,
                  rowNumber:
                    getInteger(getField(taxDetail, "rowNumber")) ??
                    getInteger(getField(taxDetail, "RowNumber")),
                  lineNbr: getInteger(getField(taxDetail, "LineNbr")),
                  recordId: firstStringField(taxDetail, ["RecordID", "RecordId"]),
                  taxId: firstStringField(taxDetail, ["TaxID", "TaxId"]),
                  taxCategory: getString(getField(taxDetail, "TaxCategory")),
                  taxType: getString(getField(taxDetail, "TaxType")),
                  customerTaxZone: firstStringField(taxDetail, ["CustomerTaxZone", "TaxZone"]),
                  taxRate: getDecimalValue(getField(taxDetail, "TaxRate")),
                  taxableAmount: firstString(
                    getDecimalValue(getField(taxDetail, "TaxableAmount")),
                    getDecimalValue(getField(taxDetail, "TaxableAmt"))
                  ),
                  taxAmount: firstString(
                    getDecimalValue(getField(taxDetail, "TaxAmount")),
                    getDecimalValue(getField(taxDetail, "TaxAmt"))
                  ),
                  lastSyncedAt: importAt,
                })),
              });
              deltas.taxDetailsUpserted += createdTaxDetails.count;
            }

            const details = getArray(getField(fullOrder, "Details"));
            const existingOrderLines = await tx.orderLine.findMany({
              where: { orderId: order.id },
              select: {
                id: true,
                lineNbr: true,
                requestedOn: true,
                eta: true,
                inventoryId: true,
                lineDescription: true,
                itemType: true,
                itemClass: true,
                taxCategory: true,
                warehouseId: true,
                orderQty: true,
                openQty: true,
                discountedUnitPrice: true,
              },
            });
            const existingOrderLinesByLineNbr = new Map(
              existingOrderLines.map((line) => [line.lineNbr, line])
            );
            const existingOrderLineIds = existingOrderLines.map((line) => line.id);
            const existingAllocations =
              existingOrderLineIds.length > 0
                ? await tx.orderLineAllocation.findMany({
                    where: { orderLineId: { in: existingOrderLineIds } },
                    select: {
                      id: true,
                      orderLineId: true,
                      allocated: true,
                      completed: true,
                      qty: true,
                      inventoryId: true,
                      lineNbr: true,
                      splitLineNbr: true,
                    },
                  })
                : [];
            const existingAllocationsByLineAndSplit = new Map(
              existingAllocations.map((allocation) => [
                allocationLookupKey(allocation.orderLineId, allocation.splitLineNbr),
                allocation,
              ])
            );

            const requestedDateKeys = new Set<string>();
            const requestedDateDeliverableLineCounts = new Map<string, number>();
            const incomingLineNbrs = new Set<number>();
            const retainedOrderLineIds = new Set<string>();
            const incomingAllocationKeys = new Set<string>();
            const currentOrderLinesForDeliveryGroups: Array<{
              id: string;
              lineNbr: number;
              inventoryId: string | null;
              itemType: string | null;
              requestedOn: Date | null;
            }> = [];

            for (const detail of details) {
              const lineNbr = getInteger(getField(detail, "LineNbr"));
              if (lineNbr === null) {
                errors.push(
                  errorFor("SalesOrder detail is missing LineNbr; line skipped", {
                    orderNumber,
                    orderType,
                  })
                );
                continue;
              }
              incomingLineNbrs.add(lineNbr);

              const requestedDate = getDateValue(getField(detail, "RequestedOn"));
              const requestedDateKey = requestedDate ? dateKeyFromValue(requestedDate) : null;
              if (requestedDateKey) {
                requestedDateKeys.add(requestedDateKey);
              }

              const lineData = {
                orderType,
                orderNumber,
                requestedOn: requestedDate,
                lineNbr,
                inventoryId: getString(getField(detail, "InventoryID")),
                lineDescription: getString(getField(detail, "LineDescription")),
                itemType: normalizeSalesOrderItemType(getField(detail, "ItemType"))!,
                itemClass: getString(getField(detail, "ItemClass")),
                taxCategory: getString(getField(detail, "TaxCategory")),
                eta: getDateValue(getField(detail, "ETA")),
                orderQty: getDecimalValue(getField(detail, "OrderQty")),
                openQty: getDecimalValue(getField(detail, "OpenQty")),
                discountedUnitPrice: getDecimalValue(getField(detail, "DiscountedUnitPrice")),
                warehouseId: getString(getField(detail, "WarehouseID")),
                lastSyncedAt: importAt,
              };
              const deliverableLine = isDeliverableOrderLineItemType(lineData.itemType);
              if (requestedDateKey && deliverableLine) {
                requestedDateDeliverableLineCounts.set(
                  requestedDateKey,
                  (requestedDateDeliverableLineCounts.get(requestedDateKey) ?? 0) + 1
                );
              }

              const existingOrderLine = existingOrderLinesByLineNbr.get(lineNbr) ?? null;

              if (existingOrderLine) {
                addChangeDeltas(
                  deltas,
                  await detectOrderLineChanges(tx, {
                    existing: existingOrderLine,
                    incoming: lineData,
                    entityId: existingOrderLine.id,
                    orderId: order.id,
                    orderType,
                    orderNumber,
                    lineNbr,
                    deliveryDate: requestedDate,
                  })
                );
              }

              const orderLine = await tx.orderLine.upsert({
                where: {
                  orderId_lineNbr: {
                    orderId: order.id,
                    lineNbr,
                  },
                },
                create: {
                  orderId: order.id,
                  ...lineData,
                },
                update: lineData,
              });
              deltas.linesUpserted += 1;
              retainedOrderLineIds.add(orderLine.id);
              currentOrderLinesForDeliveryGroups.push({
                id: orderLine.id,
                lineNbr,
                inventoryId: lineData.inventoryId,
                itemType: lineData.itemType,
                requestedOn: lineData.requestedOn,
              });

              for (const allocation of getArray(getField(detail, "Allocations"))) {
                const splitLineNbr = getInteger(getField(allocation, "SplitLineNbr"));
                if (splitLineNbr === null) {
                  errors.push(
                    errorFor("SalesOrder allocation is missing SplitLineNbr; allocation skipped", {
                      orderNumber,
                      orderType,
                    })
                  );
                  continue;
                }
                incomingAllocationKeys.add(allocationLookupKey(orderLine.id, splitLineNbr));

                const allocationData = {
                  orderType,
                  orderNumber,
                  lineNbr: getInteger(getField(allocation, "LineNbr")) ?? lineNbr,
                  splitLineNbr,
                  inventoryId: getString(getField(allocation, "InventoryID")),
                  allocated: getBooleanValue(getField(allocation, "Allocated")) ?? false,
                  completed: getBooleanValue(getField(allocation, "Completed")) ?? false,
                  qty: getDecimalValue(getField(allocation, "Qty")),
                  lastSyncedAt: importAt,
                };

                const existingAllocation =
                  existingOrderLine === null
                    ? null
                    : existingAllocationsByLineAndSplit.get(
                        allocationLookupKey(existingOrderLine.id, splitLineNbr)
                      ) ?? null;

                if (existingAllocation) {
                  addChangeDeltas(
                    deltas,
                    await detectOrderLineAllocationChanges(tx, {
                      existing: existingAllocation,
                      incoming: allocationData,
                      entityId: existingAllocation.id,
                      orderId: order.id,
                      orderType,
                      orderNumber,
                      orderLineId: orderLine.id,
                      lineNbr: allocationData.lineNbr,
                      splitLineNbr,
                    })
                  );
                }

                await tx.orderLineAllocation.upsert({
                  where: {
                    orderLineId_splitLineNbr: {
                      orderLineId: orderLine.id,
                      splitLineNbr,
                    },
                  },
                  create: {
                    orderLineId: orderLine.id,
                    ...allocationData,
                  },
                  update: allocationData,
                });
                deltas.allocationsUpserted += 1;
              }
            }

            const staleAllocationIds = existingAllocations
              .filter(
                (allocation) =>
                  retainedOrderLineIds.has(allocation.orderLineId) &&
                  !incomingAllocationKeys.has(
                    allocationLookupKey(allocation.orderLineId, allocation.splitLineNbr)
                  )
              )
              .map((allocation) => allocation.id);
            for (const staleAllocationIdChunk of chunkValues(staleAllocationIds, DELETE_CHUNK_SIZE)) {
              await tx.orderLineAllocation.deleteMany({
                where: { id: { in: staleAllocationIdChunk } },
              });
            }

            const staleOrderLineIds = existingOrderLines
              .filter((line) => !incomingLineNbrs.has(line.lineNbr))
              .map((line) => line.id);
            for (const staleOrderLineIdChunk of chunkValues(staleOrderLineIds, DELETE_CHUNK_SIZE)) {
              await tx.orderLine.deleteMany({
                where: { id: { in: staleOrderLineIdChunk } },
              });
            }

            const shipToAddress = getFirstRecord(getField(fullOrder, "ShipToAddress"));
            if (shipToAddress) {
              const addressData = {
                addressLine1: getString(getField(shipToAddress, "AddressLine1")),
                addressLine2: getString(getField(shipToAddress, "AddressLine2")),
                city: getString(getField(shipToAddress, "City")),
                country: getString(getField(shipToAddress, "Country")),
                postalCode: getString(getField(shipToAddress, "PostalCode")),
                state: getString(getField(shipToAddress, "State")),
                lastSyncedAt: importAt,
              };

              const existingAddress = await tx.orderAddress.findUnique({
                where: { orderId: order.id },
                select: {
                  id: true,
                  addressLine1: true,
                  addressLine2: true,
                  city: true,
                  state: true,
                  postalCode: true,
                  country: true,
                },
              });

              if (existingAddress) {
                addChangeDeltas(
                  deltas,
                  await detectOrderAddressChanges(tx, {
                    existing: existingAddress,
                    incoming: addressData,
                    entityId: existingAddress.id,
                    orderId: order.id,
                    orderType,
                    orderNumber,
                  })
                );
              }

              await tx.orderAddress.upsert({
                where: { orderId: order.id },
                create: {
                  orderId: order.id,
                  ...addressData,
                },
                update: addressData,
              });
              deltas.addressesUpserted += 1;
            }

            const deliveryGroupSync = await syncOrderDeliveryGroups(tx, {
              orderId: order.id,
              orderNumber,
              orderType,
              status,
              importAt,
              currentDeliveryGroups: [...requestedDateKeys].map((requestedDateKey) => ({
                deliveryDate: dateFromKey(requestedDateKey),
                lineCount: requestedDateDeliverableLineCounts.get(requestedDateKey) ?? 0,
              })),
            });
            deltas.deliveryGroupsUpserted += deliveryGroupSync.upserted;
            const deliveryGroupLineSync = await syncOrderDeliveryGroupLineMemberships(tx, {
              orderId: order.id,
              orderNumber,
              orderType,
              importAt,
              currentLines: currentOrderLinesForDeliveryGroups,
            });
            deltas.deliveryGroupLinesUpserted +=
              deliveryGroupLineSync.activeMembershipsUpserted;
            deltas.deliveryGroupLinesCreated += deliveryGroupLineSync.membershipsCreated;
            deltas.deliveryGroupLinesReactivated +=
              deliveryGroupLineSync.membershipsReactivated;
            deltas.deliveryGroupLinesDeactivated +=
              deliveryGroupLineSync.membershipsDeactivated;
            deltas.deliveryGroupLinesExcludedNonStock +=
              deliveryGroupLineSync.excludedNonStockLines;
            deltas.deliveryGroupLinesExcludedService +=
              deliveryGroupLineSync.excludedServiceLines;
            deltas.deliveryGroupLinesExcludedUnknownItemType +=
              deliveryGroupLineSync.excludedUnknownItemTypeLines;
            deltas.deliveryGroupLinesExcludedMissingRequestedOn +=
              deliveryGroupLineSync.excludedMissingRequestedOnLines;
            deltas.deliveryGroupLinesExcludedMissingDeliveryGroup +=
              deliveryGroupLineSync.excludedMissingDeliveryGroupLines;

            return { orderId: order.id, contactIds: [contactId, deliveryContactId].filter((id): id is string => Boolean(id)), deltas, errors };
          },
          { timeout: transactionTimeoutMs }
        );

        await observeImportedSmsConsent(prisma, transactionResult.contactIds);
        await persistOrderReadiness(transactionResult.orderId);

        addDeltas(result, transactionResult.deltas);
        result.errors.push(...transactionResult.errors);
        result.successfullyRefreshedOrders?.push({
          orderNumber: identity.orderNumber,
          orderType: identity.orderType,
        });
      } catch (error) {
        result.failedOrders += 1;
        result.errors.push(
          errorFor(`SalesOrder import failed: ${errorMessage(error)}`, {
            orderNumber: identity.orderNumber,
            orderType: identity.orderType,
          })
        );
      }
    }
  }

  return result;
}
