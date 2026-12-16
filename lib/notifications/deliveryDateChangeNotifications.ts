import { InternalNotificationPurpose, Prisma, type PrismaClient } from "../generated/prisma/client";
import { dateKey, formatContactName, formatCustomerFriendlyDate, formatJobAddress, formatJobName, formatOrderGroup, normalizeNotificationName } from "./helpers";
import { getActiveSalespersonContactMap } from "./salespersonContactCache";
import { createInternalEmailProvider, dispatchInternalNotifications } from "./internalNotificationDispatcher";

export const DATE_CHANGE_NOTIFICATION_PURPOSE = InternalNotificationPurpose.DELIVERY_DATE_CHANGE_REQUESTED;
const responseStatuses = ["PENDING", "INCOMPLETE", "UNRECOGNIZED", "AWAITING_NEW_DATE", "CHANGE_REQUESTED"] as const;
type Transaction = Pick<Prisma.TransactionClient, "deliveryConfirmation" | "internalNotificationEvent">;
type Source = "SMS" | "WEBPAGE";
const text = (value: unknown, limit = 180) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);

// Called inside the same transaction as the accepted response; no provider/ERP calls.
export async function createDeliveryDateChangeNotification(tx: Transaction, confirmationId: string, source: Source) {
  const confirmation = await tx.deliveryConfirmation.findUnique({ where: { id: confirmationId },
    include: { order: { include: { address: true } }, contact: true } });
  if (!confirmation || confirmation.status !== "NEW_DATE_REQUESTED" || !confirmation.requestedNewDate || !confirmation.requestedNewDateAt) {
    throw new Error("Accepted requested-date response required for salesperson notification");
  }
  if (dateKey(confirmation.requestedNewDate) <= dateKey(confirmation.deliveryDate)) throw new Error("A later delivery date is required");
  const order = confirmation.order;
  const contactName = normalizeNotificationName([confirmation.contact.firstName, confirmation.contact.lastName].filter(Boolean).join(" ")) || formatContactName(confirmation.contact);
  const orderGroup = formatOrderGroup(order.buyerGroup, confirmation.orderType);
  const timestamp = new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", dateStyle: "medium", timeStyle: "short" }).format(confirmation.requestedNewDateAt);
  const body = ["Customer Requested Delivery Date Change", "",
    `Order: ${confirmation.orderType} / ${confirmation.orderNumber}${orderGroup ? ` (${orderGroup})` : ""}`,
    `Customer / Job: ${text(formatJobName(order), 260) || "Not available"}`,
    `Delivery address: ${order.address ? text(formatJobAddress(order.address), 320) : "Not available"}`,
    `Contact: ${text(contactName) || "Not available"}`,
    `Contact email: ${text(confirmation.contact.email) || "Not available"}`,
    `Contact phone: ${text(confirmation.contact.phone1 ?? confirmation.contact.phone2) || "Not available"}`, "",
    `Original delivery date: ${formatCustomerFriendlyDate(confirmation.deliveryDate)}`,
    `Requested delivery date: ${formatCustomerFriendlyDate(confirmation.requestedNewDate)}`,
    `Received: ${timestamp} (America/Denver) via ${source === "SMS" ? "SMS" : "webpage"}`, "",
    "This records the customer's request. It does not, by itself, confirm the ERP date was changed.",
    "ERP update: Pending verification. Check the daily recap for the writeback result.",
  ].join("\n");
  return tx.internalNotificationEvent.upsert({
    where: { orderDeliveryGroupId_deliveryDate_purpose: { orderDeliveryGroupId: confirmation.deliveryGroupId,
      deliveryDate: confirmation.deliveryDate, purpose: DATE_CHANGE_NOTIFICATION_PURPOSE } },
    create: { orderId: confirmation.orderId, orderDeliveryGroupId: confirmation.deliveryGroupId,
      orderType: confirmation.orderType, orderNumber: confirmation.orderNumber, deliveryDate: confirmation.deliveryDate,
      purpose: DATE_CHANGE_NOTIFICATION_PURPOSE, audienceType: "SALESPERSON", status: "PENDING",
      subject: `MLD | Customer Requested Delivery Date Change - ${text(confirmation.orderNumber, 64)}${orderGroup ? ` - ${text(orderGroup, 64)}` : ""}`,
      bodyPreview: body.slice(0, 2048), messageSummary: `Customer requested ${dateKey(confirmation.deliveryDate)} -> ${dateKey(confirmation.requestedNewDate)} via ${source}` },
    update: {}, select: { id: true },
  });
}

export async function saveDeliveryDateChangeResponse(client: Pick<PrismaClient, "$transaction">, params: {
  confirmationId: string; source: Source; data: Prisma.DeliveryConfirmationUpdateManyMutationInput;
}) {
  return client.$transaction(async tx => {
    const changed = await tx.deliveryConfirmation.updateMany({ where: { id: params.confirmationId,
      status: { in: [...responseStatuses] }, requestedNewDateAt: null, confirmedAt: null },
      data: { ...params.data, requestedDateWritebackStatus: "enqueue_pending" } });
    if (!changed.count) return false;
    await createDeliveryDateChangeNotification(tx, params.confirmationId, params.source);
    return true;
  });
}

type Job = Record<string, unknown>;
type DispatchClient = Pick<PrismaClient, "internalNotificationEvent" | "deliveryConfirmation" | "salespersonContact">;
type Scope = { orderType: string; orderNumber: string };
type EmailProvider = NonNullable<Parameters<typeof dispatchInternalNotifications>[0]["provider"]>;
const object = (v: unknown): Job => v && typeof v === "object" && !Array.isArray(v) ? v as Job : {};

async function lookupWritebackJob(id: string): Promise<Job> {
  const base = process.env.MLD_QUEUE_BASE_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MLD_QUEUE_TOKEN?.trim();
  if (!base || !token) throw new Error("Queue credentials unavailable");
  const url = /^https?:\/\//i.test(base) ? base : `https://${base}`;
  const response = await fetch(`${url}/api/erp/jobs/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Writeback lookup HTTP ${response.status}`);
  return object(await response.json());
}

export function dateChangeWritebackLabel(job: Job | null, localStatus: string | null) {
  const result = object(job?.result), verification = object(result.verification);
  if (job?.status === "succeeded" && result.dryRun !== true &&
      ["written", "skipped_existing_value"].includes(String(result.status)) && verification.verified === true) {
    return "Verified in Acumatica.";
  }
  if (job?.status === "failed" || ["failed", "refused", "live_write_refused"].includes(String(result.status))) {
    return `Needs attention; ERP date change is not verified. ${text(result.reason ?? job?.error, 180)}`;
  }
  if (localStatus === "enqueue_failed") return "Needs attention; the ERP date update could not be queued.";
  return "Pending or unverified. Check the daily recap for the writeback result.";
}

export async function dispatchDeliveryDateChangeNotifications(options: {
  client?: DispatchClient; orderScope?: Scope; provider?: EmailProvider; queueLookup?: (id: string) => Promise<Job>;
} = {}) {
  const client = options.client ?? (await import("../prisma")).prisma;
  const events = await client.internalNotificationEvent.findMany({ where: {
    purpose: DATE_CHANGE_NOTIFICATION_PURPOSE, status: "PENDING", sentAt: null,
    providerName: null, providerMessageId: null, ...options.orderScope,
  }, orderBy: [{ updatedAt: "asc" }, { id: "asc" }], take: 50,
    include: { order: { select: { salespersonNumber: true } } } });
  const contacts = await getActiveSalespersonContactMap(events.map(event => event.order?.salespersonNumber), client);
  const eventIds: string[] = [];
  let missingRecipients = 0;
  for (const event of events) {
    const contact = contacts.get(event.order?.salespersonNumber?.trim() ?? "");
    const recipient = contact?.salespersonEmail?.trim();
    const valid = recipient && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient);
    if (!valid) {
      await client.internalNotificationEvent.updateMany({ where: { id: event.id, status: "PENDING", updatedAt: event.updatedAt },
        data: { recipientEmail: null, reasonSkipped: "missing_active_salesperson_email" } });
      missingRecipients++;
      continue;
    }
    const confirmation = event.orderDeliveryGroupId ? await client.deliveryConfirmation.findUnique({
      where: { deliveryGroupId_deliveryDate: { deliveryGroupId: event.orderDeliveryGroupId, deliveryDate: event.deliveryDate } },
      select: { requestedDateWritebackJobId: true, requestedDateWritebackStatus: true },
    }) : null;
    let label = dateChangeWritebackLabel(null, confirmation?.requestedDateWritebackStatus ?? null);
    if (confirmation?.requestedDateWritebackJobId) {
      try { label = dateChangeWritebackLabel(await (options.queueLookup ?? lookupWritebackJob)(confirmation.requestedDateWritebackJobId), confirmation.requestedDateWritebackStatus); }
      catch { label = "Status unavailable; verify the requested date in Acumatica or the daily recap."; }
    }
    const body = `${event.bodyPreview?.split("\nERP update:")[0] ?? ""}\nERP update: ${label}`;
    const updated = await client.internalNotificationEvent.updateMany({ where: { id: event.id, status: "PENDING", updatedAt: event.updatedAt },
      data: { recipientEmail: recipient, recipientName: contact?.salespersonName, reasonSkipped: null, reasonFailed: null, bodyPreview: body.slice(0, 2048) } });
    if (updated.count === 1) eventIds.push(event.id);
  }
  const provider = options.provider ?? createInternalEmailProvider(process.env,
    (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15000) }));
  const dispatched = await dispatchInternalNotifications({ client, eventIds, purposes: [DATE_CHANGE_NOTIFICATION_PURPOSE],
    orderScope: options.orderScope, provider });
  return { ...dispatched, checked: events.length, missingRecipients };
}
