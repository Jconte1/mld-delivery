import type { Prisma } from "../generated/prisma/client";

export type OriginalConfirmationClient = Pick<Prisma.TransactionClient, "order" | "deliveryConfirmation">;
export type OriginalConfirmationRecordingClient = OriginalConfirmationClient & Pick<Prisma.TransactionClient, "deliveryAutomationNote">;

export function calendarDeliveryDate(value: Date | string): Date {
  const key = typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
  const date = new Date(`${key}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== key) {
    throw new Error("Invalid delivery calendar date");
  }
  return date;
}

export function originalDeliveryRequiredBy(value: Date | string): Date {
  const date = calendarDeliveryDate(value);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0)).getUTCDate();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, Math.min(date.getUTCDate(), lastDay)));
}

function label(value: Date | string) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" })
    .format(calendarDeliveryDate(value));
}

// Informational only. Never use this date to decide eligibility or validate a requested date.
export function originalDeliveryPolicyMessage(originalDate?: Date | string | null) {
  return originalDate
    ? `Please take delivery within 30 days of your originally confirmed delivery date of ${label(originalDate)}, by ${label(originalDeliveryRequiredBy(originalDate))}.`
    : "Please take delivery within 30 days of your originally requested delivery date.";
}

export function originalDeliveryGroupPolicyMessage(orders: {
  orderNumber: string; originalConfirmedDeliveryDate?: Date | string | null;
}[]) {
  const messages = orders.map(order => ({ order, message: originalDeliveryPolicyMessage(order.originalConfirmedDeliveryDate) }));
  if (new Set(messages.map(row => row.message)).size <= 1) return messages[0]?.message ?? originalDeliveryPolicyMessage();
  return messages.map(({ order, message }) => `Order ${order.orderNumber}: ${message}`).join("\n\n");
}

export function originalDeliveryConfirmationNote(input: {
  contactName: string; deliveryDate: Date | string; originalConfirmedDeliveryDate?: Date | string | null;
}) {
  const name = input.contactName.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim() || "Customer";
  const confirmed = `${name} confirmed delivery for ${label(input.deliveryDate)}.`;
  return input.originalConfirmedDeliveryDate
    ? `${confirmed} Original confirmed delivery date: ${label(input.originalConfirmedDeliveryDate)}. Delivery required by ${label(originalDeliveryRequiredBy(input.originalConfirmedDeliveryDate))}.`
    : `${confirmed} ${originalDeliveryPolicyMessage()}`;
}

// Run inside the transaction that claims the confirmation. First write wins across all channels/groups.
export async function captureOriginalConfirmedDeliveryDate(client: OriginalConfirmationClient, input: {
  orderId: string; confirmationId: string; deliveryDate: Date; confirmedAt: Date;
}) {
  const existing = await client.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { originalConfirmedDeliveryDate: true } });
  if (existing.originalConfirmedDeliveryDate) return existing.originalConfirmedDeliveryDate;
  // Retained actual confirmations are evidence; ERP markers alone are not a known original date.
  const earliest = await client.deliveryConfirmation.findFirst({
    where: { orderId: input.orderId, confirmedAt: { not: null } }, orderBy: [{ confirmedAt: "asc" }, { id: "asc" }],
    select: { id: true, deliveryDate: true, confirmedAt: true },
  });
  await client.order.updateMany({ where: { id: input.orderId, originalConfirmedDeliveryDate: null }, data: {
    originalConfirmedDeliveryDate: calendarDeliveryDate(earliest?.deliveryDate ?? input.deliveryDate),
    originalDeliveryConfirmedAt: earliest?.confirmedAt ?? input.confirmedAt,
    originalDeliveryConfirmationId: earliest?.id ?? input.confirmationId,
  } });
  return (await client.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { originalConfirmedDeliveryDate: true } })).originalConfirmedDeliveryDate!;
}

export async function recordOriginalDeliveryConfirmation(client: OriginalConfirmationRecordingClient, input: {
  orderId: string; confirmationId: string; orderType: string; orderNumber: string;
  contactName: string; deliveryDate: Date; confirmedAt: Date;
}) {
  const originalDate = await captureOriginalConfirmedDeliveryDate(client, input);
  const sourceKey = `response:${input.confirmationId}:confirmed`;
  await client.deliveryAutomationNote.upsert({ where: { sourceKey }, update: {}, create: {
    sourceKey, orderType: input.orderType, orderNumber: input.orderNumber, interval: "42/41/40",
    action: "CUSTOMER_CONFIRMED", occurredAt: input.confirmedAt,
    note: `Automation: ${originalDeliveryConfirmationNote({ contactName: input.contactName,
      deliveryDate: input.deliveryDate, originalConfirmedDeliveryDate: originalDate })}`,
  } });
  return originalDate;
}
