import type { OrderCompleteCandidate } from "./orderComplete";
import { formatOrderGroup } from "./helpers";
import { withSmsOptOutFooter } from "./smsFormatting";

export function renderOrderComplete(order: OrderCompleteCandidate & { buyerGroup?: string | null }, channel: "SMS" | "EMAIL") {
  const reference = `${order.orderType} ${order.orderNumber}`;
  const group = formatOrderGroup(order.buyerGroup, order.orderType);
  const description = group ? `${group} order` : "order";
  const body = `MLD: Your ${description} ${reference} is complete. Thank you for choosing MLD.`;
  const textBody = channel === "SMS" ? withSmsOptOutFooter(body) : body;
  return { subject: `MLD | ${description} ${reference} is complete`, textBody };
}
