import { formatCustomerFriendlyDate, normalizeNotificationName } from "./helpers";
import { originalDeliveryConfirmationNote } from "./originalConfirmedDeliveryDate";

export const AUTOMATION_NOTE_INTERVALS = ["DAY_42","DAY_14","DAY_12","DAY_10","DAY_8"];
export type AutomationNoteInput = { sourceKey:string; orderType:string; orderNumber:string; interval:string; action:string;
  detail:string; contactName?:string|null; contactId?:string|null; channel?:string|null; recipient?:string|null; occurredAt:Date;
  dependencyJobId?:string|null; dependencyKind?:string|null;
  confirmationPolicy?: { deliveryDate: Date; originalConfirmedDeliveryDate: Date | null } };
const clean = (value: string) => value.replace(/[\r\n\t]+/g," ").replace(/\s+/g," ").trim();
export function automationContactName(contact: { firstName?:string|null; lastName?:string|null; displayName?:string|null; companyName?:string|null } | null | undefined) {
  return normalizeNotificationName([contact?.firstName,contact?.lastName].filter(Boolean).join(" ")) ??
    normalizeNotificationName(contact?.displayName ?? contact?.companyName) ?? "Contact name unavailable";
}
export function automationNoteRecord(input: AutomationNoteInput) {
  if(!Number.isFinite(input.occurredAt.getTime())) throw new Error("Invalid note timestamp");
  const timestamp = new Intl.DateTimeFormat("en-US",{timeZone:"America/Denver",dateStyle:"medium",timeStyle:"long"}).format(input.occurredAt);
  const contact = `${input.contactName || "Contact name unavailable"}${input.contactId ? ` (ID ${input.contactId})` : ""}`;
  const target = input.channel ? ` Channel: ${input.channel}${input.recipient ? ` to ${input.recipient}` : ""}.` : "";
  return { sourceKey:input.sourceKey,orderType:input.orderType,orderNumber:input.orderNumber,interval:input.interval,action:input.action,
    note: input.confirmationPolicy
      ? `Automation: ${originalDeliveryConfirmationNote({ contactName: input.contactName ?? "Customer", ...input.confirmationPolicy })}`
      : `Automation: ${timestamp}. Contact: ${clean(contact)}.${clean(target) ? ` ${clean(target)}` : ""} Action: ${clean(input.detail)}`,
    occurredAt:input.occurredAt,dependencyJobId:input.dependencyJobId ?? null,dependencyKind:input.dependencyKind ?? null };
}
export function automationTouchLabel(event: {intervalType:string;dedupeKey:string;actionType:string}) {
  if(event.intervalType === "DAY_42") {
    if(event.dedupeKey.includes("touch_3")) return {interval:"40",label:"Final 6-week confirmation reminder"};
    if(event.dedupeKey.includes("touch_2") || event.actionType === "DELIVERY_CONFIRMATION_REMINDER") return {interval:"41",label:"First 6-week confirmation reminder"};
    return {interval:"42",label:"Initial 6-week confirmation request"};
  }
  const interval=event.intervalType.replace("DAY_","");
  return {interval,label:interval === "8" ? "Prepayment hold customer notification" : `${interval}-day delivery reminder`};
}
export function automationDate(value:Date) { return formatCustomerFriendlyDate(value); }

export function automationDependencyOutcome(kind:string|null, job:Record<string,unknown>): { terminal:boolean; verified:boolean; detail:string } {
  const result=job.result && typeof job.result === "object" ? job.result as Record<string,unknown> : {};
  const verification=result.verification && typeof result.verification === "object" ? result.verification as Record<string,unknown> : {};
  if(!["succeeded","failed","resolved"].includes(String(job.status))) return {terminal:false,verified:false,detail:"ERP update pending"};
  const confirmed = kind === "confirmation" && result.status === "written" && Boolean(result.readbackValues);
  const requested = kind === "requested_date" && ["written","skipped_existing_value"].includes(String(result.status)) && verification.verified === true;
  const held = kind === "hold" && result.status === "succeeded" && verification.holdAfter === true;
  const verified=job.status === "succeeded" && result.dryRun !== true && (confirmed || requested || held);
  return {terminal:true,verified,detail:verified ? "ERP update verified by readback." : `ERP update not verified. Result: ${clean(String(result.reason ?? result.status ?? job.error ?? job.status)).slice(0,250)}.`};
}
