import {
  getRequestedDeliveryDateRouteNote,
  type DeliveryDateEligibilityAddress,
} from "@/lib/notifications/deliveryDateEligibility";
import {
  cleanNotificationText,
  dateKey,
  formatCustomerFriendlyDate,
  formatDeliveryDescription,
  normalizeCustomerDisplayText,
  normalizeNotificationName,
} from "@/lib/notifications/helpers";
import { shortenDeliveryConfirmationLink } from "@/lib/notifications/deliveryConfirmationLinks";
import { withSmsOptOutFooter } from "./smsFormatting";

const CONFIRMED_RESPONSES = new Set(["Y", "YES", "CONFIRM", "CONFIRMED"]);
const CHANGE_REQUESTED_RESPONSES = new Set(["N", "NO", "CHANGE", "RESCHEDULE"]);

export type SmsConfirmationResponseKind = "confirmed" | "change_requested" | "unrecognized";

export type SmsConfirmationResponseParseResult = {
  kind: SmsConfirmationResponseKind;
  rawResponse: string;
  normalizedResponse: string;
};

export type RequestedDeliveryDateParseResult =
  | {
      valid: true;
      rawValue: string;
      date: Date;
      dateKey: string;
    }
  | {
      valid: false;
      rawValue: string;
      reason: "invalid_format";
    };

export function normalizeSmsConfirmationResponse(input: string | null | undefined) {
  return cleanNotificationText(input)?.toUpperCase() ?? "";
}

export function parseSmsConfirmationResponse(
  input: string | null | undefined
): SmsConfirmationResponseParseResult {
  const rawResponse = input ?? "";
  const normalizedResponse = normalizeSmsConfirmationResponse(input);

  if (CONFIRMED_RESPONSES.has(normalizedResponse)) {
    return { kind: "confirmed", rawResponse, normalizedResponse };
  }

  if (CHANGE_REQUESTED_RESPONSES.has(normalizedResponse)) {
    return { kind: "change_requested", rawResponse, normalizedResponse };
  }

  return { kind: "unrecognized", rawResponse, normalizedResponse };
}

export function parseRequestedDeliveryDate(
  input: string | null | undefined
): RequestedDeliveryDateParseResult {
  const rawValue = input ?? "";
  const trimmed = cleanNotificationText(input) ?? "";
  const match = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);

  if (!match) {
    return { valid: false, rawValue, reason: "invalid_format" };
  }

  const month = Number(match[1]);
  const day = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return { valid: false, rawValue, reason: "invalid_format" };
  }

  return {
    valid: true,
    rawValue,
    date,
    dateKey: dateKey(date),
  };
}

export function getSmsInvalidDateFormatMessage() {
  return withSmsOptOutFooter("We could not read that date. Please reply with the new delivery date in MM/DD/YYYY format.");
}

export function getSmsUnrecognizedResponseMessage() {
  return withSmsOptOutFooter("Sorry, we did not understand that. Reply Y to confirm or N to change your delivery date.");
}

export function getSmsChangeRequestedNextStepMessage() {
  return withSmsOptOutFooter("Please provide the new delivery date in MM/DD/YYYY format.");
}

export function render42DaySmsConfirmationMessage(params: {
  orderNumber: string;
  contactName: string;
  buyerGroup?: string | null;
  jobName: string;
  deliveryDate: Date | string;
  link: string;
  deliveryAddress?: DeliveryDateEligibilityAddress | null;
}) {
  const contactName = normalizeNotificationName(params.contactName) ?? "there";
  const firstName = contactName.split(/\s+/)[0] || contactName;
  const jobName = normalizeCustomerDisplayText(params.jobName) ?? "your delivery";
  const deliveryDescription = formatDeliveryDescription(params.buyerGroup);
  const link = shortenDeliveryConfirmationLink(cleanNotificationText(params.link) ?? "");
  const routeNote = getRequestedDeliveryDateRouteNote(params.deliveryAddress, "sms");
  const routeNoteParagraph = routeNote ? `\n\n${routeNote}` : "";

  return `MLD: Order# ${params.orderNumber}:\n\nHello ${firstName}, we are 6 weeks out! Your ${deliveryDescription} for ${jobName} is scheduled for ${formatCustomerFriendlyDate(params.deliveryDate)}.${routeNoteParagraph}\n\nReply Y to confirm or N to request a different delivery date.\n\nFor Delivery Details: ${link}\n\nReply STOP to opt out.`;
}

export function render42DaySmsConfirmationReminderMessage(params: {
  buyerGroup?: string | null;
  orderNumber: string;
  contactName?: string | null;
  jobName?: string | null;
  deliveryDate: Date | string;
  link: string;
  deliveryAddress?: DeliveryDateEligibilityAddress | null;
  touchNumber?: 2 | 3;
}) {
  const link = shortenDeliveryConfirmationLink(cleanNotificationText(params.link) ?? "");
  const routeNote = getRequestedDeliveryDateRouteNote(params.deliveryAddress, "sms");
  const routeNoteParagraph = routeNote ? `\n\n${routeNote}` : "";
  const deliveryDate = formatCustomerFriendlyDate(params.deliveryDate);
  const contactName = normalizeNotificationName(params.contactName);
  const requestIntro = contactName ? `Hello ${contactName.split(/\s+/)[0]}, please` : "Please";
  const jobName = normalizeCustomerDisplayText(params.jobName);
  const jobContext = jobName && jobName.toUpperCase() !== "MAIN" && jobName !== "your delivery"
    ? ` for ${jobName}` : "";

  if (params.touchNumber === 3) {
    return `MLD Final reminder: Order# ${params.orderNumber}:\n\n${requestIntro} confirm or request a different date for your Mountain Land Design ${formatDeliveryDescription(params.buyerGroup)}${jobContext} on ${deliveryDate}.${routeNoteParagraph}\n\nReply Y or N.\n\nFor Delivery Details: ${link}\n\nReply STOP to opt out.`;
  }

  return `MLD Reminder: Order# ${params.orderNumber}:\n\n${requestIntro} confirm your Mountain Land Design ${formatDeliveryDescription(params.buyerGroup)}${jobContext} scheduled for ${deliveryDate}.${routeNoteParagraph}\n\nReply Y to confirm or N to request a different date.\n\nFor Delivery Details: ${link}\n\nReply STOP to opt out.`;
}

export function buildDeliveryConfirmationScopeKey(params: {
  orderType: string;
  orderNumber: string;
  deliveryDate: Date | string;
  deliveryGroupId: string;
}) {
  return [
    "delivery_confirmation",
    params.orderType.trim(),
    params.orderNumber.trim(),
    dateKey(params.deliveryDate),
    params.deliveryGroupId.trim(),
  ].join(":");
}
