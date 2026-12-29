// Soft launch applies to ERP Turn In Date (SalesOrder.Date), not delivery date.
// Set to null to retire this restriction without adding an environment switch.
// Keep Queue's delivery discovery cutoff aligned when changing or retiring it.
export const NOTIFICATION_TURN_IN_DATE_CUTOFF: string | null = "2026-12-21";

export function notificationLaunchBlockReason(turnInDate: unknown):
  "turn_in_date_missing_or_invalid" | "turn_in_date_before_soft_launch" | null {
  if (NOTIFICATION_TURN_IN_DATE_CUTOFF === null) return null;
  const raw = turnInDate && typeof turnInDate === "object" && "value" in turnInDate
    ? (turnInDate as { value: unknown }).value : turnInDate;
  const text = raw instanceof Date
    ? (Number.isFinite(raw.getTime()) ? raw.toISOString().slice(0, 10) : "")
    : typeof raw === "string" ? raw.trim() : "";
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(text);
  if (!match || !Number.isFinite(Date.parse(text))) return "turn_in_date_missing_or_invalid";
  const day = match[0].slice(0, 10);
  const calendar = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (calendar.toISOString().slice(0, 10) !== day) return "turn_in_date_missing_or_invalid";
  // Keep the ERP calendar date; converting an offset timestamp could change its day.
  return day < NOTIFICATION_TURN_IN_DATE_CUTOFF ? "turn_in_date_before_soft_launch" : null;
}

export function erpNotificationLaunchBlockReason(order: unknown) {
  return notificationLaunchBlockReason(order && typeof order === "object"
    ? (order as Record<string, unknown>).Date : null);
}
