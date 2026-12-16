import {
  normalizeEmailForOptOut,
  normalizeSmsPhoneForOptOut,
} from "@/lib/notifications/notificationAddressNormalization";

export const NOTIFICATION_INTERVAL_TYPES = [
  "DAY_180",
  "DAY_90",
  "DAY_60",
  "DAY_42",
  "DAY_30",
  "DAY_14",
  "DAY_12",
  "DAY_10",
  "DAY_8",
  "DAY_2",
] as const;

export const NOTIFICATION_ACTION_TYPES = [
  "DELIVERY_REMINDER",
  "DELIVERY_CONFIRMATION_REQUEST",
  "DELIVERY_CONFIRMATION_REMINDER",
  "PAYMENT_REQUEST",
  "PAYMENT_ENFORCEMENT",
  "BACKORDER_REPORT",
  "INTERNAL_EMAIL",
  "MANUAL_REVIEW",
] as const;

export type NotificationIntervalType = (typeof NOTIFICATION_INTERVAL_TYPES)[number];
export type NotificationActionType = (typeof NOTIFICATION_ACTION_TYPES)[number];
export type NotificationChannel = "SMS" | "EMAIL";

export const DELIVERY_DATE_WEEKEND_SKIP_REASON = "delivery_date_weekend";

export type NotificationContactInput = {
  smsOptIn?: boolean | null;
  emailOptIn?: boolean | null;
  phoneCallOptIn?: boolean | null;
  phone1?: string | null;
  phone2?: string | null;
  email?: string | null;
};

export type NotificationOptOutState = {
  activeSmsOptOut?: boolean;
  activeEmailOptOut?: boolean;
  activeSmsOptOutPhones?: string[];
  activeEmailOptOutEmails?: string[];
};

export type SelectedNotificationChannel =
  | {
      selectedChannel: "SMS";
      channelReason: string;
      recipientPhone: string;
      recipientEmail?: undefined;
    }
  | {
      selectedChannel: "EMAIL";
      channelReason: string;
      recipientEmail: string;
      recipientPhone?: undefined;
    }
  | {
      selectedChannel: null;
      channelReason: string;
      recipientEmail?: undefined;
      recipientPhone?: undefined;
    };

export function cleanNotificationText(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed || null;
}

const CUSTOMER_DISPLAY_UPPERCASE_TOKENS = new Set([
  "AK",
  "AL",
  "AR",
  "AZ",
  "CA",
  "CO",
  "CT",
  "DC",
  "DE",
  "FL",
  "GA",
  "HI",
  "IA",
  "ID",
  "IL",
  "IN",
  "KS",
  "KY",
  "LA",
  "MA",
  "MD",
  "ME",
  "MI",
  "MN",
  "MO",
  "MS",
  "MT",
  "NC",
  "ND",
  "NE",
  "NH",
  "NJ",
  "NM",
  "NV",
  "NY",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VA",
  "VT",
  "WA",
  "WI",
  "WV",
  "WY",
  "INC",
  "LLC",
  "MLD",
  "P.O.",
  "PO",
  "USA",
]);

const CUSTOMER_DISPLAY_TITLECASE_TOKENS = new Map([
  ["APARTMENT", "Apartment"],
  ["APT", "Apt"],
  ["BUILDING", "Building"],
  ["BLDG", "Bldg"],
  ["FLOOR", "Floor"],
  ["STE", "Ste"],
  ["SUITE", "Suite"],
  ["UNIT", "Unit"],
]);

function compactWhitespace(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function isMostlyUppercase(value: string) {
  const letters = value.match(/[A-Za-z]/g) ?? [];
  if (letters.length < 3) return false;
  const uppercaseLetters = letters.filter((letter) => letter === letter.toUpperCase()).length;
  return uppercaseLetters / letters.length >= 0.8;
}

function isModelLikeDisplayText(value: string) {
  const cleaned = value.trim();
  if (/\s/.test(cleaned)) return false;
  return /[A-Za-z]/.test(cleaned) && /\d/.test(cleaned) && /[-/#_.]/.test(cleaned);
}

function titleCasePlainCustomerToken(value: string) {
  const upper = value.toUpperCase();
  if (CUSTOMER_DISPLAY_UPPERCASE_TOKENS.has(upper)) return upper;
  if (CUSTOMER_DISPLAY_TITLECASE_TOKENS.has(upper)) {
    return CUSTOMER_DISPLAY_TITLECASE_TOKENS.get(upper)!;
  }
  if (/^\d+[A-Z]?$/.test(upper)) return upper;

  const apostropheTitle = value
    .toLowerCase()
    .replace(/(^|')([a-z])/g, (match) => match.toUpperCase());
  return apostropheTitle
    .replace(/^Mc([a-z])/, (_match, letter: string) => `Mc${letter.toUpperCase()}`)
    .replace(/^Mac([a-z])/, (_match, letter: string) => `Mac${letter.toUpperCase()}`);
}

function titleCaseCustomerDisplayToken(value: string): string {
  if (!value) return value;
  if (value.includes("/")) {
    return value.split("/").map(titleCaseCustomerDisplayToken).join("/");
  }
  if (value.includes("-")) {
    return value.split("-").map(titleCaseCustomerDisplayToken).join("-");
  }

  const match = value.match(/^([^A-Za-z0-9]*)(.*?)([^A-Za-z0-9.]*)$/);
  if (!match) return titleCasePlainCustomerToken(value);
  const [, prefix, core, suffix] = match;
  if (!core) return value;
  return `${prefix}${titleCasePlainCustomerToken(core)}${suffix}`;
}

export function normalizeCustomerDisplayText(value: string | null | undefined) {
  const cleaned = cleanNotificationText(value);
  if (!cleaned) return null;
  const compacted = compactWhitespace(cleaned);
  if (isModelLikeDisplayText(compacted)) return compacted;
  if (!isMostlyUppercase(compacted)) return compacted;
  return compacted.split(" ").map(titleCaseCustomerDisplayToken).join(" ");
}

export function normalizeNotificationName(value: string | null | undefined) {
  const normalized = normalizeCustomerDisplayText(value);
  if (!normalized) return null;
  if (normalized === "there") return normalized;
  return normalized.split(" ").map(token =>
    /[a-z]/.test(token) && token === token.toLowerCase()
      ? titleCaseCustomerDisplayToken(token) : token
  ).join(" ");
}

export function dateKey(value: Date | string) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);

  const trimmed = value.trim();
  const dateOnly = trimmed.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  return dateOnly ?? trimmed;
}

export function dateFromKey(value: Date | string) {
  const key = dateKey(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    throw new Error(`Invalid date value: ${String(value)}`);
  }

  return new Date(`${key}T00:00:00.000Z`);
}

export function addDays(value: Date | string, days: number) {
  const date = dateFromKey(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

export function getNotificationTargetDate(runDate: Date | string, intervalDays: number) {
  return addDays(runDate, intervalDays);
}

export function isWeekendDate(value: Date | string) {
  const day = dateFromKey(value).getUTCDay();
  return day === 0 || day === 6;
}

export function isWeekendDeliveryDate(deliveryDate: Date | string) {
  return isWeekendDate(deliveryDate);
}

export function isEligibleDeliveryDateForCustomerNotification(deliveryDate: Date | string) {
  return !isWeekendDeliveryDate(deliveryDate);
}

export function getDeliveryDateCustomerNotificationSkipReason(deliveryDate: Date | string) {
  return isEligibleDeliveryDateForCustomerNotification(deliveryDate)
    ? null
    : DELIVERY_DATE_WEEKEND_SKIP_REASON;
}

export function selectNotificationChannel(
  contact: NotificationContactInput,
  optOutState: NotificationOptOutState = {}
): SelectedNotificationChannel {
  const optedOutPhones = new Set(
    optOutState.activeSmsOptOutPhones?.map(normalizeSmsPhoneForOptOut).filter(Boolean)
  );
  const optedOutEmails = new Set(
    optOutState.activeEmailOptOutEmails?.map(normalizeEmailForOptOut).filter(Boolean)
  );

  const phone =
    [contact.phone1, contact.phone2]
      .map(cleanNotificationText)
      .find((candidate) => {
        const normalized = normalizeSmsPhoneForOptOut(candidate);
        return normalized && !optedOutPhones.has(normalized);
      }) ?? null;
  const email = cleanNotificationText(contact.email);
  const normalizedEmail = normalizeEmailForOptOut(email);

  if (contact.smsOptIn === true && phone && !optOutState.activeSmsOptOut) {
    return {
      selectedChannel: "SMS",
      channelReason: "sms_opted_in_phone_available",
      recipientPhone: phone,
    };
  }

  if (
    email &&
    contact.emailOptIn === true &&
    !optOutState.activeEmailOptOut &&
    (!normalizedEmail || !optedOutEmails.has(normalizedEmail))
  ) {
    return {
      selectedChannel: "EMAIL",
      channelReason: "email_available_sms_unavailable",
      recipientEmail: email,
    };
  }

  return {
    selectedChannel: null,
    channelReason: "no_automated_channel_available",
  };
}

export function buildNotificationDedupeKey(params: {
  orderType: string;
  orderNumber: string;
  deliveryDate: Date | string;
  intervalType: NotificationIntervalType;
  actionType: NotificationActionType;
}) {
  return [
    "delivery_notification",
    params.orderType.trim(),
    params.orderNumber.trim(),
    dateKey(params.deliveryDate),
    params.intervalType,
    params.actionType,
  ].join(":");
}

export function isDefaultNotificationLocation(locationDescription?: string | null, locationId?: string | null) {
  const id = String(locationId ?? "").trim().toUpperCase();
  const description = String(locationDescription ?? "").trim().toUpperCase();
  return id === "MAIN" || !description || ["MAIN", "PRIMARY LOCATION"].includes(description);
}

export function formatJobName(params: {
  customerDescription?: string | null;
  locationDescription?: string | null;
  locationId?: string | null;
}) {
  const customerDescription = normalizeCustomerDisplayText(params.customerDescription);
  const locationDescription = normalizeCustomerDisplayText(params.locationDescription);

  if (!locationDescription || isDefaultNotificationLocation(locationDescription, params.locationId)) {
    return customerDescription ?? "your delivery";
  }

  if (!customerDescription) return locationDescription;
  return `${customerDescription} / ${locationDescription}`;
}

export function formatJobAddress(params: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
}) {
  const cityStatePostal = [params.city, params.state, params.postalCode]
    .map(normalizeCustomerDisplayText)
    .filter(Boolean);

  return [
    normalizeCustomerDisplayText(params.addressLine1),
    normalizeCustomerDisplayText(params.addressLine2),
    cityStatePostal.join(" "),
  ]
    .filter(Boolean)
    .join(", ");
}

export function formatCustomerFriendlyDate(value: Date | string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(dateFromKey(value));
}

export function formatCustomerFriendlyDateTime(value: Date | string) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";

  return `${part("month")} ${part("day")}, ${part("year")} at ${part("hour")}:${part(
    "minute"
  )} ${part("dayPeriod")} ${part("timeZoneName")}`.replace(/\s+/g, " ").trim();
}

export function formatCurrencyAmount(value: string | number | null | undefined) {
  if (value === null || value === undefined) return "$0.00";
  const numeric =
    typeof value === "number" ? value : Number(String(value).trim().replace(/,/g, ""));
  if (!Number.isFinite(numeric)) return String(value);

  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numeric);
}

export function getDeliveryReminderIntro(intervalType: NotificationIntervalType) {
  switch (intervalType) {
    case "DAY_180":
      return "we are still a ways out, but wanted to remind you that";
    case "DAY_90":
      return "we are 3 months out! This is a reminder that";
    case "DAY_60":
      return "we are 2 months out! This is a reminder that";
    default:
      return "this is a reminder that";
  }
}

export function formatOrderGroup(buyerGroup: string | null | undefined, orderType?: string | null) {
  const value = cleanNotificationText(buyerGroup);
  const labels: Record<string, string> = {
    APPLIANCE: "Appliance", APPLIANCES: "Appliance", PLUMBING: "Plumbing", HARDWARE: "Hardware",
    FIREPLACE: "Fireplace", FIREPLACES: "Fireplace",
  };
  if (value) return labels[value.toUpperCase()] ?? normalizeCustomerDisplayText(value);
  const type = orderType?.trim().toUpperCase();
  if (type && ["PG", "PL"].includes(type)) return "Plumbing";
  if (type && ["HW", "HC"].includes(type)) return "Hardware";
  if (type && ["SO", "R1", "RP", "C1"].includes(type)) return "Appliance";
  return null;
}

export function getSalesOrderBuyerGroup(order: unknown) {
  if (!order || typeof order !== "object") return null;
  const row = order as Record<string, unknown>;
  const custom = row.custom as { Document?: Record<string, unknown> } | undefined;
  for (const raw of [custom?.Document?.AttributeBUYERGROUP, row.BuyerGroup, row.AttributeBUYERGROUP,
    row.SOOrder_AttributeBUYERGROUP, row["SOOrder.AttributeBUYERGROUP"]]) {
    const value = raw && typeof raw === "object" && "value" in raw ? raw.value : raw;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function formatDeliveryDescription(buyerGroup: string | null | undefined) {
  const cleanedBuyerGroup = formatOrderGroup(buyerGroup);
  return cleanedBuyerGroup ? `${cleanedBuyerGroup} delivery` : "delivery";
}

export function formatContactName(params: {
  companyName?: string | null;
  displayName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}) {
  const fullName = [params.firstName, params.lastName]
    .map(normalizeNotificationName)
    .filter(Boolean)
    .join(" ");

  return (
    normalizeNotificationName(params.firstName) ??
    normalizeNotificationName(params.displayName) ??
    normalizeNotificationName(fullName) ??
    normalizeNotificationName(params.companyName) ??
    "there"
  );
}

export function renderDeliveryReminderMessage(params: {
  intervalType: NotificationIntervalType;
  orderNumber: string;
  contactName: string;
  buyerGroup?: string | null;
  jobName: string;
  jobAddress: string;
  deliveryDate: Date | string;
}) {
  const summarySentence = renderDeliveryReminderSummarySentence(params);

  return `MLD: Order ${params.orderNumber}:\n\n${summarySentence}`;
}

export function renderDeliveryReminderSummarySentence(params: {
  intervalType: NotificationIntervalType;
  contactName: string;
  buyerGroup?: string | null;
  jobName: string;
  jobAddress: string;
  deliveryDate: Date | string;
}) {
  const intro = getDeliveryReminderIntro(params.intervalType);
  const deliveryDescription = formatDeliveryDescription(params.buyerGroup);
  const contactName = normalizeNotificationName(params.contactName) ?? "there";
  const jobName = normalizeCustomerDisplayText(params.jobName) ?? params.jobName;
  const jobAddress = normalizeCustomerDisplayText(params.jobAddress) ?? "the job site";

  return `Hello ${contactName}, ${intro} your ${deliveryDescription} for ${jobName} at ${jobAddress} is scheduled for ${formatCustomerFriendlyDate(params.deliveryDate)}.`;
}

export function buildDeliveryReminderMessage(params: {
  orderNumber: string;
  contactName: string;
  buyerGroup?: string | null;
  jobName: string;
  jobAddress: string;
  deliveryDate: Date | string;
}) {
  return renderDeliveryReminderMessage({
    intervalType: "DAY_180",
    ...params,
  });
}

export function buildDeliveryReminderEmailSubject(deliveryDate: Date | string) {
  return `MLD | Delivery reminder for ${formatCustomerFriendlyDate(deliveryDate)}`;
}

export function renderDeliveryReminderEmailSubject(params: {
  buyerGroup?: string | null;
  jobName?: string | null;
  deliveryDate: Date | string;
}) {
  const buyerGroup = formatOrderGroup(params.buyerGroup);
  const jobName = normalizeCustomerDisplayText(params.jobName);
  const deliveryDate = formatCustomerFriendlyDate(params.deliveryDate);

  if (buyerGroup && jobName && jobName !== "your delivery") {
    return `MLD | ${buyerGroup} delivery reminder: ${jobName} - ${deliveryDate}`;
  }

  if (!buyerGroup && jobName && jobName !== "your delivery") {
    return `MLD | Delivery reminder: ${jobName} - ${deliveryDate}`;
  }

  if (buyerGroup) {
    return `MLD | ${buyerGroup} delivery reminder - ${deliveryDate}`;
  }

  return `MLD | Delivery reminder - ${deliveryDate}`;
}
