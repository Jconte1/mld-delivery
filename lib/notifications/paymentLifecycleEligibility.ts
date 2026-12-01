import type { DeliveryGroupPaymentEvaluation } from "../delivery-payment/deliveryGroupPayment";
import { isExcludedDeliveryOrderType } from "@/lib/acumatica/client/acumaticaClient";

export function paymentLifecycleBlockReason(order: {
  orderType?: string | null;
  confirmVia?: string | null;
  confirmWith?: string | null;
  acumaticaOneWeekConfirmed?: boolean | null;
}) {
  if (isExcludedDeliveryOrderType(order.orderType)) return "excluded_order_type";
  if (!order.confirmVia?.trim() || !order.confirmWith?.trim()) return "six_week_confirmation_incomplete";
  if (order.acumaticaOneWeekConfirmed === true) return "one_week_confirmation_already_true";
  return null;
}

export function paymentIsCleared(payment: DeliveryGroupPaymentEvaluation) {
  return Boolean(payment.paymentTerms) && payment.calculationWarnings.length === 0 &&
    (payment.paymentStatus === "not_applicable" || payment.paymentStatus === "no_balance_due");
}

export function clearanceSourceAllowed(interval: string) {
  return ["DAY_14", "DAY_12", "DAY_10"].includes(interval);
}
