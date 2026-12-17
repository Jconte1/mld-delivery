import {
  DeliveryConfirmationStatus,
  NotificationChannel,
  Prisma,
} from "@/lib/generated/prisma/client";
import {
  SMS_CONFIRMED_VIA_VALUE,
  enqueueDeliveryConfirmationAttributeWriteback,
  type EnqueueDeliveryConfirmationAttributeWritebackOptions,
} from "@/lib/notifications/deliveryConfirmationAttributeWritebackQueue";
import {
  enqueueDeliveryRequestedDateWriteback,
  loadDeliveryRequestedDateWritebackLineNumbers,
  type EnqueueDeliveryRequestedDateWritebackOptions,
} from "@/lib/notifications/deliveryRequestedDateWritebackQueue";
import {
  enqueueSmsOptOutContactWritebacks,
  type ContactOptInWritebackDispatchOptions,
} from "@/lib/notifications/contactOptInWritebackActions";
import {
  DELIVERY_MANUAL_REVIEW_REASONS,
  formatManualReviewNote,
} from "@/lib/notifications/deliveryConfirmationManualReview";
import {
  getSmsAmbiguousReplyMessage,
  getSmsChangeRequestedNextStepMessage,
  getSmsConfirmedMessage,
  getSmsHelpMessage,
  getSmsNewDateReceivedMessage,
  getSmsOptInMessage,
  getSmsUnmatchedReplyMessage,
  getSmsUnrecognizedClarificationMessage,
  getSmsUnrecognizedFinalMessage,
  normalizeDeliverySmsBody,
  normalizePhoneToE164,
  parseDeliverySmsReplyIntent,
  phonesMatch,
  validateRequestedDeliveryDate,
  type DeliverySmsReplyIntent,
} from "@/lib/notifications/deliveryConfirmationSmsReplies";
import { dateFromKey, dateKey } from "@/lib/notifications/helpers";
import { normalizeSmsPhoneForOptOut } from "@/lib/notifications/notificationAddressNormalization";
import { prisma } from "@/lib/prisma";
import { recordSmsConsentSignal, supportsSmsConsentSync } from "./smsConsentSync";
import type { TwilioFormPayload } from "@/lib/notifications/twilioWebhook";
import { groupCustomerInclude, respondToNotificationGroup, type CustomerResponsePorts } from "./deliveryNotificationGroupCustomer";
import { saveDeliveryDateChangeResponse } from "./deliveryDateChangeNotifications";
import { recordOriginalDeliveryConfirmation, originalDeliveryGroupPolicyMessage } from "./originalConfirmedDeliveryDate";
import { automationContactName } from "./deliveryAutomationNoteCopy";
import { withSmsOptOutFooter } from "./smsFormatting";

type DeliveryTwilioInboundClient = Pick<
  typeof prisma,
  "twilioInboundMessage" | "deliveryConfirmation" | "smsOptOut" | "contact" | "orderDeliveryGroupLine"
> & Pick<typeof prisma, "$transaction"> & Partial<Pick<typeof prisma, "deliveryNotificationGroup">>;

type InboundCandidate = Awaited<ReturnType<typeof findActiveDeliveryConfirmationCandidates>>[number];

export type HandleTwilioInboundSmsResult = {
  inboundMessageId: string;
  messageSid: string | null;
  parsedIntent: DeliverySmsReplyIntent;
  matchStatus:
    | "MATCHED"
    | "AMBIGUOUS"
    | "UNMATCHED"
    | "OPTED_OUT"
    | "OPTED_IN"
    | "HELP"
    | "DUPLICATE"
    | "ERROR";
  deliveryConfirmationId: string | null;
  notificationEventId: string | null;
  responseMessage: string | null;
  writebackJobId?: string | null;
  writebackError?: string | null;
  duplicate: boolean;
  optOutContactsMatched?: number;
  optOutContactsUpdated?: number;
  optOutWritebacksQueued?: number;
  optOutWritebacksDeduped?: number;
  optOutWritebackFailures?: number;
};

const ACTIVE_SMS_CONFIRMATION_STATUSES = [
  DeliveryConfirmationStatus.PENDING,
  DeliveryConfirmationStatus.AWAITING_NEW_DATE,
  DeliveryConfirmationStatus.CHANGE_REQUESTED,
  DeliveryConfirmationStatus.UNRECOGNIZED,
  DeliveryConfirmationStatus.INCOMPLETE,
] as const;

const deliveryConfirmationSmsCandidateInclude = {
  contact: {
    select: {
      contactId: true,
      displayName: true,
      companyName: true,
      firstName: true,
      lastName: true,
      email: true,
      phone1: true,
      phone2: true,
    },
  },
  notificationEvent: {
    select: {
      id: true,
      createdAt: true,
      scheduledAt: true,
      triggeredAt: true,
      sentAt: true,
    },
  },
  orderDeliveryGroup: {
    select: {
      id: true,
      isActive: true,
      deliveryDate: true,
      order: {
        select: {
          confirmVia: true,
        },
      },
    },
  },
  order: {
    select: {
      confirmVia: true,
      address: {
        select: {
          state: true,
          postalCode: true,
        },
      },
    },
  },
} as const;

function payloadValue(payload: TwilioFormPayload, keys: string[]) {
  for (const key of keys) {
    const value = payload[key]?.trim();
    if (value) return value;
  }
  return null;
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function rawPayloadJson(payload: TwilioFormPayload) {
  return payload as Prisma.InputJsonObject;
}

function isAwaitingNewDate(status: DeliveryConfirmationStatus) {
  return (
    status === DeliveryConfirmationStatus.AWAITING_NEW_DATE ||
    status === DeliveryConfirmationStatus.CHANGE_REQUESTED
  );
}

function normalizeAcumaticaConfirmVia(value: unknown) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

async function findExistingProcessedInboundMessage(
  client: DeliveryTwilioInboundClient,
  messageSid: string | null
) {
  if (!messageSid) return null;

  return client.twilioInboundMessage.findUnique({
    where: { messageSid },
    select: {
      id: true,
      messageSid: true,
      parsedIntent: true,
      matchStatus: true,
      deliveryConfirmationId: true,
      notificationEventId: true,
      responseMessage: true,
      processedAt: true,
      receivedAt: true,
    },
  });
}

async function createInboundMessage(params: {
  client: DeliveryTwilioInboundClient;
  payload: TwilioFormPayload;
  messageSid: string | null;
  fromPhone: string | null;
  toPhone: string | null;
  body: string | null;
  normalizedBody: string;
  parsedIntent: DeliverySmsReplyIntent;
  now: Date;
}) {
  const data = {
    messageSid: params.messageSid,
    accountSid: payloadValue(params.payload, ["AccountSid"]),
    messagingServiceSid: payloadValue(params.payload, ["MessagingServiceSid"]),
    fromPhone: params.fromPhone,
    toPhone: params.toPhone,
    body: params.body,
    normalizedBody: params.normalizedBody,
    parsedIntent: params.parsedIntent,
    matchStatus: "UNPROCESSED",
    rawPayload: rawPayloadJson(params.payload),
    receivedAt: params.now,
  };

  try {
    return await params.client.twilioInboundMessage.create({
      data,
      select: { id: true },
    });
  } catch (error) {
    if (!isUniqueConstraintError(error) || !params.messageSid) throw error;
    const existing = await params.client.twilioInboundMessage.findUnique({
      where: { messageSid: params.messageSid },
      select: { id: true },
    });
    if (!existing) throw error;
    return existing;
  }
}

async function finishInboundMessage(params: {
  client: DeliveryTwilioInboundClient;
  id: string;
  matchStatus: HandleTwilioInboundSmsResult["matchStatus"];
  parsedIntent: DeliverySmsReplyIntent;
  deliveryConfirmationId?: string | null;
  notificationEventId?: string | null;
  responseMessage?: string | null;
  error?: string | null;
  now: Date;
}) {
  await params.client.twilioInboundMessage.update({
    where: { id: params.id },
    data: {
      matchStatus: params.matchStatus,
      parsedIntent: params.parsedIntent,
      deliveryConfirmationId: params.deliveryConfirmationId ?? undefined,
      notificationEventId: params.notificationEventId ?? undefined,
      responseMessage: params.responseMessage ?? null,
      responseSent: Boolean(params.responseMessage),
      error: params.error ?? null,
      processedAt: params.now,
    },
  });
}

type MatchingSmsContact = {
  contactId: string;
  phone1: string | null;
  phone2: string | null;
};

async function findMatchingContactIdsByNormalizedPhone(
  client: DeliveryTwilioInboundClient,
  normalizedPhone: string
) {
  const contacts = await client.contact.findMany({
    where: {
      OR: [{ phone1: { not: null } }, { phone2: { not: null } }],
    },
    select: { contactId: true, phone1: true, phone2: true },
  });

  const matchingIds = new Set<string>();
  for (const contact of contacts as MatchingSmsContact[]) {
    if (
      normalizeSmsPhoneForOptOut(contact.phone1) === normalizedPhone ||
      normalizeSmsPhoneForOptOut(contact.phone2) === normalizedPhone
    ) {
      matchingIds.add(contact.contactId);
    }
  }

  return Array.from(matchingIds);
}

async function findActiveSmsOptOutByNormalizedPhone(
  client: DeliveryTwilioInboundClient,
  normalizedPhone: string
) {
  const activeOptOuts = await client.smsOptOut.findMany({
    where: { isActive: true },
    select: { id: true, phone: true },
  });

  return activeOptOuts.find(
    (optOut) => normalizeSmsPhoneForOptOut(optOut.phone) === normalizedPhone
  );
}

async function upsertSmsOptOut(params: {
  client: DeliveryTwilioInboundClient;
  phone: string;
  body: string | null;
  now: Date;
}) {
  const normalizedPhone = normalizeSmsPhoneForOptOut(params.phone);
  if (!normalizedPhone) {
    throw new Error("SMS opt-out requires a non-empty phone number");
  }

  const matchingContactIds = await findMatchingContactIdsByNormalizedPhone(
    params.client,
    normalizedPhone
  );
  const contactId = matchingContactIds.length === 1 ? matchingContactIds[0] : null;
  const existing = await findActiveSmsOptOutByNormalizedPhone(params.client, normalizedPhone);
  const data = {
    contactId,
    phone: normalizedPhone,
    source: "TWILIO_INBOUND_KEYWORD",
    reason: params.body,
    optedOutAt: params.now,
    optedBackInAt: null,
    isActive: true,
  };

  if (existing) {
    const optOut = await params.client.smsOptOut.update({
      where: { id: existing.id },
      data,
      select: { id: true },
    });
    const updateResult =
      matchingContactIds.length > 0
        ? await params.client.contact.updateMany({
            where: { contactId: { in: matchingContactIds } },
            data: { smsOptIn: false },
          })
        : { count: 0 };
    return {
      optOutId: optOut.id,
      normalizedPhone,
      matchingContactIds,
      contactsMatched: matchingContactIds.length,
      contactsUpdated: updateResult.count,
      optOutCreatedOrUpdated: "updated" as const,
    };
  }

  const optOut = await params.client.smsOptOut.create({
    data,
    select: { id: true },
  });
  const updateResult =
    matchingContactIds.length > 0
      ? await params.client.contact.updateMany({
          where: { contactId: { in: matchingContactIds } },
          data: { smsOptIn: false },
        })
      : { count: 0 };

  return {
    optOutId: optOut.id,
    normalizedPhone,
    matchingContactIds,
    contactsMatched: matchingContactIds.length,
    contactsUpdated: updateResult.count,
    optOutCreatedOrUpdated: "created" as const,
  };
}

async function optBackInSms(params: {
  client: DeliveryTwilioInboundClient;
  phone: string;
  body: string | null;
  now: Date;
}) {
  const normalizedPhone = normalizeSmsPhoneForOptOut(params.phone);
  if (!normalizedPhone) return;

  const activeOptOuts = await params.client.smsOptOut.findMany({
    where: { isActive: true },
    select: { id: true, phone: true },
  });
  const matchingIds = activeOptOuts
    .filter((optOut) => normalizeSmsPhoneForOptOut(optOut.phone) === normalizedPhone)
    .map((optOut) => optOut.id);
  if (matchingIds.length === 0) return;

  await params.client.smsOptOut.updateMany({
    where: {
      id: { in: matchingIds },
      isActive: true,
    },
    data: {
      source: "TWILIO_INBOUND_KEYWORD",
      reason: params.body,
      optedBackInAt: params.now,
      isActive: false,
    },
  });
}

async function findActiveDeliveryConfirmationCandidates(params: {
  client: DeliveryTwilioInboundClient;
  fromPhone: string;
  now: Date;
}) {
  const today = dateFromKey(dateKey(params.now));
  const recentFloor = new Date(params.now.getTime() - 60 * 24 * 60 * 60 * 1000);

  const candidates = await params.client.deliveryConfirmation.findMany({
    where: {
      status: { in: [...ACTIVE_SMS_CONFIRMATION_STATUSES] },
      deliveryDate: { gte: today },
      OR: [
        { linkExpiresAt: null },
        { linkExpiresAt: { gte: params.now } },
        { createdAt: { gte: recentFloor } },
      ],
      contact: {
        OR: [{ phone1: { not: null } }, { phone2: { not: null } }],
      },
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    include: deliveryConfirmationSmsCandidateInclude,
  });

  return candidates.filter(
    (candidate) =>
      phonesMatch(candidate.contact.phone1, params.fromPhone) ||
      phonesMatch(candidate.contact.phone2, params.fromPhone)
  );
}

type SmsCurrentStateRefreshResult =
  | { ok: true; candidate: InboundCandidate }
  | { ok: false; responseMessage: string; error: string | null };

type SmsCurrentStateRefresher = (params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
}) => Promise<SmsCurrentStateRefreshResult>;

function getSmsStaleConfirmationMessage() {
  return "MLD: This previous delivery confirmation request is no longer valid. Please contact your salesperson or use the latest confirmation link. Reply STOP to opt out.";
}

function getSmsAlreadyConfirmedInErpMessage() {
  return "MLD: This delivery is already confirmed. Please contact your salesperson if you need to make a change. Reply STOP to opt out.";
}

function getSmsRefreshFailedMessage() {
  return "MLD: We could not verify the latest delivery details. Please contact your salesperson before confirming or requesting a new date. Reply STOP to opt out.";
}

function isSmsCandidateStale(candidate: InboundCandidate, now: Date) {
  if (candidate.status === DeliveryConfirmationStatus.EXPIRED) return true;
  if (candidate.linkExpiredAt) return true;
  if (candidate.linkExpiresAt && candidate.linkExpiresAt.getTime() < now.getTime()) return true;
  if (!candidate.orderDeliveryGroup) return false;
  if (!candidate.orderDeliveryGroup.isActive) return true;
  return dateKey(candidate.orderDeliveryGroup.deliveryDate) !== dateKey(candidate.deliveryDate);
}

function isSmsCandidateAlreadyConfirmedInErp(candidate: InboundCandidate) {
  return Boolean(
    normalizeAcumaticaConfirmVia(candidate.order?.confirmVia) ||
      normalizeAcumaticaConfirmVia(candidate.orderDeliveryGroup?.order?.confirmVia)
  );
}

async function defaultSmsCurrentStateRefresher(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
}): Promise<SmsCurrentStateRefreshResult> {
  try {
    const { importSalesOrdersForLineRequestedOn } = await import("@/lib/erp/importSalesOrders");
    await importSalesOrdersForLineRequestedOn(params.candidate.deliveryDate, {
      orderLookups: [
        {
          orderNumber: params.candidate.orderNumber,
          orderType: params.candidate.orderType,
        },
      ],
      includeUnqualifiedOrderLookups: true,
    });

    const refreshed = await params.client.deliveryConfirmation.findUnique({
      where: { id: params.candidate.id },
      include: deliveryConfirmationSmsCandidateInclude,
    });
    if (!refreshed) {
      return {
        ok: false,
        responseMessage: getSmsRefreshFailedMessage(),
        error: "DeliveryConfirmation was not found after current-state refresh",
      };
    }

    return { ok: true, candidate: refreshed as InboundCandidate };
  } catch (error) {
    return {
      ok: false,
      responseMessage: getSmsRefreshFailedMessage(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function noopSmsCurrentStateRefresher(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
}): Promise<SmsCurrentStateRefreshResult> {
  return { ok: true, candidate: params.candidate };
}

function smsCurrentStateBlockMessage(candidate: InboundCandidate, now: Date) {
  if (isSmsCandidateStale(candidate, now)) return getSmsStaleConfirmationMessage();
  if (isSmsCandidateAlreadyConfirmedInErp(candidate)) return getSmsAlreadyConfirmedInErpMessage();
  return null;
}

async function markAmbiguousCandidates(params: {
  client: DeliveryTwilioInboundClient;
  candidates: InboundCandidate[];
  fromPhone: string | null;
  body: string | null;
  now: Date;
}) {
  await params.client.deliveryConfirmation.updateMany({
    where: { id: { in: params.candidates.map((candidate) => candidate.id) } },
    data: {
      manualReviewRequired: true,
      manualReviewReason: DELIVERY_MANUAL_REVIEW_REASONS.AMBIGUOUS_SMS_REPLY,
      manualReviewMarkedAt: params.now,
      manualReviewNotes: formatManualReviewNote({
        reason: DELIVERY_MANUAL_REVIEW_REASONS.AMBIGUOUS_SMS_REPLY,
        phone: params.fromPhone,
        body: params.body,
      }),
    },
  });
}

async function applyInvalidDateResponse(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
  body: string | null;
  normalizedBody: string;
  now: Date;
}) {
  const validation = validateRequestedDeliveryDate({
    rawValue: params.body ?? "",
    currentDeliveryDate: params.candidate.deliveryDate,
    address: params.candidate.order.address,
    now: params.now,
  });

  await params.client.deliveryConfirmation.update({
    where: { id: params.candidate.id },
    data: {
      responseChannel: NotificationChannel.SMS,
      rawResponse: params.body,
      normalizedResponse: validation.valid ? validation.dateKey : params.normalizedBody,
      requestedNewDateRaw: params.body,
      lastSmsResponseAt: params.now,
      lastSmsResponseBody: params.body,
    },
  });

  return validation.responseMessage;
}

async function applyRequestedDate(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
  body: string | null;
  now: Date;
  queueOptions?: EnqueueDeliveryRequestedDateWritebackOptions;
}) {
  const validation = validateRequestedDeliveryDate({
    rawValue: params.body ?? "",
    currentDeliveryDate: params.candidate.deliveryDate,
    address: params.candidate.order.address,
    now: params.now,
  });

  if (!validation.valid) {
    await params.client.deliveryConfirmation.update({
      where: { id: params.candidate.id },
      data: {
        responseChannel: NotificationChannel.SMS,
        rawResponse: params.body,
        normalizedResponse: validation.reason,
        requestedNewDateRaw: params.body,
        lastSmsResponseAt: params.now,
        lastSmsResponseBody: params.body,
      },
    });
    return { responseMessage: validation.responseMessage, writebackJobId: null, error: null };
  }

  if (!params.client.$transaction) throw new Error("Requested-date response requires a transactional client");
  const accepted = await saveDeliveryDateChangeResponse(params.client as Pick<typeof prisma, "$transaction">, {
    confirmationId: params.candidate.id,
    source: "SMS",
    data: {
      status: DeliveryConfirmationStatus.NEW_DATE_REQUESTED,
      responseChannel: NotificationChannel.SMS,
      rawResponse: params.body,
      normalizedResponse: validation.dateKey,
      requestedNewDate: validation.date,
      requestedNewDateRaw: validation.rawValue,
      requestedNewDateAt: params.now,
      manualReviewRequired: true,
      manualReviewReason: DELIVERY_MANUAL_REVIEW_REASONS.NEW_DATE_REQUESTED,
      manualReviewMarkedAt: params.now,
      manualReviewNotes: formatManualReviewNote({
        reason: DELIVERY_MANUAL_REVIEW_REASONS.NEW_DATE_REQUESTED,
        phone: params.candidate.contact.phone1 ?? params.candidate.contact.phone2,
        body: params.body,
      }),
      lastSmsResponseAt: params.now,
      lastSmsResponseBody: params.body,
    },
  });

  if (!accepted) return { responseMessage: "MLD: A response has already been recorded for this delivery. Please contact your salesperson for additional changes. Reply STOP to opt out.", writebackJobId: null, error: null };

  const responseMessage = getSmsNewDateReceivedMessage(validation.date);

  try {
    const lineNumbers = await loadDeliveryRequestedDateWritebackLineNumbers({
      deliveryGroupId: params.candidate.deliveryGroupId,
      client: params.client,
    });
    const queued = await enqueueDeliveryRequestedDateWriteback(
      {
        orderType: params.candidate.orderType,
        orderNumber: params.candidate.orderNumber,
        deliveryConfirmationId: params.candidate.id,
        deliveryGroupId: params.candidate.deliveryGroupId,
        originalDeliveryDate: params.candidate.deliveryDate,
        requestedDeliveryDate: validation.date,
        lineNumbers,
        source: "SMS",
        requestedAt: params.now,
        contact: {
          displayName: params.candidate.contact.displayName,
          companyName: params.candidate.contact.companyName,
          firstName: params.candidate.contact.firstName,
          lastName: params.candidate.contact.lastName,
          email: params.candidate.contact.email,
          phone: params.candidate.contact.phone1 ?? params.candidate.contact.phone2,
        },
      },
      params.queueOptions
    );
    await params.client.deliveryConfirmation.update({
      where: { id: params.candidate.id },
      data: {
        requestedDateWritebackJobId: queued.jobId,
        requestedDateWritebackStatus: "queued",
        requestedDateWritebackPayload: queued.payload,
        requestedDateWritebackError: null,
        requestedDateWritebackQueuedAt: params.now,
        requestedDateWritebackCheckedAt: null,
        requestedDateWritebackCompletedAt: null,
      },
    });

    return { responseMessage, writebackJobId: queued.jobId, error: null };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    await params.client.deliveryConfirmation.update({
      where: { id: params.candidate.id },
      data: {
        requestedDateWritebackStatus: "enqueue_failed",
        requestedDateWritebackError: errorMessage.slice(0, 2048),
        requestedDateWritebackCheckedAt: params.now,
      },
    });
    return {
      responseMessage,
      writebackJobId: null,
      error: errorMessage,
    };
  }
}

async function applyUnrecognizedResponse(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
  body: string | null;
  normalizedBody: string;
  now: Date;
}) {
  const currentCount = params.candidate.unrecognizedResponseCount ?? 0;
  const newCount = currentCount + 1;
  const tooMany = newCount >= 3;

  await params.client.deliveryConfirmation.update({
    where: { id: params.candidate.id },
    data: {
      status: DeliveryConfirmationStatus.UNRECOGNIZED,
      responseChannel: NotificationChannel.SMS,
      rawResponse: params.body,
      normalizedResponse: params.normalizedBody,
      unrecognizedResponseCount: { increment: 1 },
      lastSmsResponseAt: params.now,
      lastSmsResponseBody: params.body,
      manualReviewRequired: tooMany ? true : undefined,
      manualReviewReason: tooMany
        ? DELIVERY_MANUAL_REVIEW_REASONS.TOO_MANY_UNRECOGNIZED_RESPONSES
        : undefined,
      manualReviewMarkedAt: tooMany ? params.now : undefined,
      manualReviewNotes: tooMany
        ? formatManualReviewNote({
            reason: DELIVERY_MANUAL_REVIEW_REASONS.TOO_MANY_UNRECOGNIZED_RESPONSES,
            phone: params.candidate.contact.phone1 ?? params.candidate.contact.phone2,
            body: params.body,
          })
        : undefined,
    },
  });

  if (newCount < 3) return getSmsUnrecognizedClarificationMessage();
  if (newCount === 3) return getSmsUnrecognizedFinalMessage();
  return null;
}

async function applyConfirmation(params: {
  client: DeliveryTwilioInboundClient;
  candidate: InboundCandidate;
  body: string | null;
  normalizedBody: string;
  now: Date;
  queueOptions?: EnqueueDeliveryConfirmationAttributeWritebackOptions;
}) {
  const { claimed, originalDate } = await params.client.$transaction(async tx => {
    const claimed = await tx.deliveryConfirmation.updateMany({
      where: { id: params.candidate.id, confirmedAt: null, requestedNewDateAt: null,
        status: { in: ["PENDING", "INCOMPLETE", "UNRECOGNIZED", "AWAITING_NEW_DATE", "CHANGE_REQUESTED"] } },
      data: {
        status: DeliveryConfirmationStatus.CONFIRMED,
        responseChannel: NotificationChannel.SMS,
        rawResponse: params.body,
        normalizedResponse: params.normalizedBody,
        confirmedAt: params.now,
        requestedNewDate: null,
        requestedNewDateRaw: null,
        requestedNewDateAt: null,
        lastSmsResponseAt: params.now,
        lastSmsResponseBody: params.body,
        manualReviewRequired: false,
        manualReviewReason: null,
        manualReviewMarkedAt: null,
        manualReviewNotes: null,
      },
    });
    const originalDate = claimed.count ? await recordOriginalDeliveryConfirmation(tx, {
      orderId: params.candidate.orderId, confirmationId: params.candidate.id,
      orderType: params.candidate.orderType, orderNumber: params.candidate.orderNumber, contactName: automationContactName(params.candidate.contact),
      deliveryDate: params.candidate.deliveryDate, confirmedAt: params.now,
    }) : null;
    return { claimed, originalDate };
  });
  if (!claimed.count) return { responseMessage: getSmsConfirmedMessage(), writebackJobId: null, error: null };
  const updated = params.candidate;

  try {
    const queued = await enqueueDeliveryConfirmationAttributeWriteback(
      {
        orderType: updated.orderType,
        orderNumber: updated.orderNumber,
        deliveryConfirmationId: updated.id,
        deliveryGroupId: updated.deliveryGroupId,
        deliveryDate: updated.deliveryDate,
        confirmedVia: SMS_CONFIRMED_VIA_VALUE,
        source: "SMS",
        contact: {
          displayName: params.candidate.contact.displayName,
          companyName: params.candidate.contact.companyName,
          firstName: params.candidate.contact.firstName,
          lastName: params.candidate.contact.lastName,
          email: params.candidate.contact.email,
          phone: params.candidate.contact.phone1 ?? params.candidate.contact.phone2,
        },
      },
      params.queueOptions
    );
    await params.client.deliveryConfirmation.update({
      where: { id: params.candidate.id },
      data: {
        confirmationWritebackJobId: queued.jobId,
        confirmationWritebackStatus: "queued",
        confirmationWritebackPayload: queued.payload,
        confirmationWritebackError: null,
        confirmationWritebackQueuedAt: params.now,
        confirmationWritebackCheckedAt: null,
        confirmationWritebackCompletedAt: null,
      },
    });

    return { responseMessage: getSmsConfirmedMessage(originalDate), writebackJobId: queued.jobId, error: null };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    await params.client.deliveryConfirmation.update({
      where: { id: params.candidate.id },
      data: {
        confirmationWritebackStatus: "enqueue_failed",
        confirmationWritebackError: errorMessage.slice(0, 2048),
        confirmationWritebackCheckedAt: params.now,
      },
    });
    return {
      responseMessage: getSmsConfirmedMessage(originalDate),
      writebackJobId: null,
      error: errorMessage,
    };
  }
}

function result(params: {
  inboundMessageId: string;
  messageSid: string | null;
  parsedIntent: DeliverySmsReplyIntent;
  matchStatus: HandleTwilioInboundSmsResult["matchStatus"];
  deliveryConfirmationId?: string | null;
  notificationEventId?: string | null;
  responseMessage?: string | null;
  writebackJobId?: string | null;
  writebackError?: string | null;
  duplicate?: boolean;
  optOutContactsMatched?: number;
  optOutContactsUpdated?: number;
  optOutWritebacksQueued?: number;
  optOutWritebacksDeduped?: number;
  optOutWritebackFailures?: number;
}): HandleTwilioInboundSmsResult {
  return {
    inboundMessageId: params.inboundMessageId,
    messageSid: params.messageSid,
    parsedIntent: params.parsedIntent,
    matchStatus: params.matchStatus,
    deliveryConfirmationId: params.deliveryConfirmationId ?? null,
    notificationEventId: params.notificationEventId ?? null,
    responseMessage: params.responseMessage ?? null,
    writebackJobId: params.writebackJobId,
    writebackError: params.writebackError,
    duplicate: params.duplicate ?? false,
    optOutContactsMatched: params.optOutContactsMatched,
    optOutContactsUpdated: params.optOutContactsUpdated,
    optOutWritebacksQueued: params.optOutWritebacksQueued,
    optOutWritebacksDeduped: params.optOutWritebacksDeduped,
    optOutWritebackFailures: params.optOutWritebackFailures,
  };
}

export async function handleTwilioInboundSms(params: {
  payload: TwilioFormPayload;
  prismaClient?: DeliveryTwilioInboundClient;
  now?: Date;
  queueOptions?: EnqueueDeliveryConfirmationAttributeWritebackOptions &
    EnqueueDeliveryRequestedDateWritebackOptions;
  contactOptInWriteback?: ContactOptInWritebackDispatchOptions;
  currentStateRefresher?: SmsCurrentStateRefresher;
  groupResponsePorts?: CustomerResponsePorts;
}): Promise<HandleTwilioInboundSmsResult> {
  const client = params.prismaClient ?? prisma;
  const now = params.now ?? new Date();
  const currentStateRefresher =
    params.currentStateRefresher ??
    (params.prismaClient ? noopSmsCurrentStateRefresher : defaultSmsCurrentStateRefresher);
  const messageSid = payloadValue(params.payload, ["MessageSid", "SmsMessageSid", "SmsSid"]);
  const fromPhone = normalizePhoneToE164(payloadValue(params.payload, ["From"]));
  const toPhone = normalizePhoneToE164(payloadValue(params.payload, ["To"]));
  const body = payloadValue(params.payload, ["Body"]) ?? "";
  const normalizedBody = normalizeDeliverySmsBody(body);
  const providerIntent = payloadValue(params.payload, ["OptOutType"])?.trim().toUpperCase();
  const parsedIntent = providerIntent === "STOP" || providerIntent === "START" || providerIntent === "HELP"
    ? providerIntent : parseDeliverySmsReplyIntent(body);

  const existing = await findExistingProcessedInboundMessage(client, messageSid);
  if (existing?.processedAt && !(existing.matchStatus === "ERROR" && (parsedIntent === "STOP" || parsedIntent === "START"))) {
    return result({
      inboundMessageId: existing.id,
      messageSid,
      parsedIntent: existing.parsedIntent as DeliverySmsReplyIntent,
      matchStatus: "DUPLICATE",
      deliveryConfirmationId: existing.deliveryConfirmationId,
      notificationEventId: existing.notificationEventId,
      responseMessage: existing.responseMessage,
      duplicate: true,
    });
  }

  const inbound = existing ?? (await createInboundMessage({
    client,
    payload: params.payload,
    messageSid,
    fromPhone,
    toPhone,
    body,
    normalizedBody,
    parsedIntent,
    now,
  }));

  try {
    if (!fromPhone) {
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "UNMATCHED",
        responseMessage: null,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "UNMATCHED",
      });
    }

    if ((parsedIntent === "STOP" || parsedIntent === "START") && supportsSmsConsentSync(client)) {
      if (!messageSid) throw new Error("sms_consent_message_sid_required");
      if (parsedIntent === "START" && providerIntent !== "START" && !["START", "UNSTOP"].includes(normalizedBody)) {
        throw new Error("sms_consent_start_not_verified_by_twilio_or_standard_keyword");
      }
      const consent = await recordSmsConsentSignal({ client, phone: fromPhone, optedIn: parsedIntent === "START",
        source: parsedIntent === "START" ? "twilio_start" : "twilio_stop", eventKey: `inbound:${messageSid}`,
        occurredAt: existing?.receivedAt ?? now, now });
      const responseMessage = providerIntent ? null : parsedIntent === "START" ? getSmsOptInMessage() : null;
      const matchStatus = parsedIntent === "START" ? "OPTED_IN" : "OPTED_OUT";
      await finishInboundMessage({ client, id: inbound.id, parsedIntent, matchStatus, responseMessage, now });
      return result({ inboundMessageId: inbound.id, messageSid, parsedIntent, matchStatus, responseMessage,
        optOutContactsMatched: consent.contactsMatched, optOutContactsUpdated: consent.contactsMatched });
    }

    if (parsedIntent === "STOP") {
      const optOutResult = await upsertSmsOptOut({ client, phone: fromPhone, body, now });
      const writebackResult = await enqueueSmsOptOutContactWritebacks({
        client,
        contactIds: optOutResult.matchingContactIds,
        relatedSmsOptOutId: optOutResult.optOutId,
        dispatchOptions: params.contactOptInWriteback,
      });
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "OPTED_OUT",
        responseMessage: null,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "OPTED_OUT",
        optOutContactsMatched: optOutResult.contactsMatched,
        optOutContactsUpdated: optOutResult.contactsUpdated,
        optOutWritebacksQueued: writebackResult.queued,
        optOutWritebacksDeduped: writebackResult.deduped,
        optOutWritebackFailures: writebackResult.failed,
      });
    }

    if (parsedIntent === "START") {
      const responseMessage = getSmsOptInMessage();
      await optBackInSms({ client, phone: fromPhone, body, now });
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "OPTED_IN",
        responseMessage,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "OPTED_IN",
        responseMessage,
      });
    }

    if (parsedIntent === "HELP") {
      const responseMessage = providerIntent ? null : getSmsHelpMessage();
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "HELP",
        responseMessage,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "HELP",
        responseMessage,
      });
    }

    const candidates = await findActiveDeliveryConfirmationCandidates({ client, fromPhone, now });

    if (candidates.length === 0) {
      const responseMessage = getSmsUnmatchedReplyMessage();
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "UNMATCHED",
        responseMessage,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "UNMATCHED",
        responseMessage,
      });
    }

    // Multiple confirmations are unambiguous only when they are exactly the members
    // of one successfully sent SMS group. Never infer grouping from phone alone.
    if (candidates.length > 1 && client.deliveryNotificationGroup) {
      const ids = new Set(candidates.map(c => c.id));
      const groups = await client.deliveryNotificationGroup.findMany({ where: {
        intervalType: "DAY_42", channel: "SMS", responseAt: null,
        members: { some: { deliveryConfirmationId: { in: [...ids] } } },
      }, include: groupCustomerInclude, orderBy: { createdAt: "desc" } });
      const matching = groups.filter(g => g.members.length === ids.size &&
        g.members.every(m => m.deliveryConfirmationId && ids.has(m.deliveryConfirmationId)) &&
        ["SUBMITTED", "DELIVERED"].includes(g.attempts[0]?.status ?? "") &&
        phonesMatch(g.attempts[0]?.recipient, fromPhone));
      const group = matching[0];
      if (group) {
        let responseMessage = "MLD: Reply Y to confirm these orders, or N to request a new date.";
        let error: string | null = null;
        let requestedDate: string | undefined;
        if (parsedIntent === "REQUESTED_DATE") {
          const validation = validateRequestedDeliveryDate({ rawValue: body ?? "", currentDeliveryDate: group.deliveryDate,
            address: group.members[0].notificationEvent.order.address, now });
          if (validation.valid) requestedDate = validation.dateKey;
          else responseMessage = validation.responseMessage;
        }
        if (parsedIntent === "CONFIRM" || parsedIntent === "CHANGE_REQUEST" || requestedDate) {
          try {
            const response = await respondToNotificationGroup({ client: client as typeof prisma, token: group.linkToken,
              action: parsedIntent === "CONFIRM" ? "CONFIRM" : requestedDate ? "REQUEST_DATE" : "CHANGE_REQUEST",
              requestedDate, source: "SMS", rawResponse: body ?? undefined, now, ports: params.groupResponsePorts });
            error = response.jobs.filter(j => j.error).map(j => `${j.order}: ${j.error}`).join("; ") || null;
            responseMessage = error ? "MLD: Your response was saved, but some order updates need attention. Please contact MLD to verify." :
              parsedIntent === "CONFIRM" ? `MLD: Thank you. Orders ${group.members.map(m => m.notificationEvent.orderNumber).join(", ")} are confirmed.` :
              requestedDate ? "MLD: Your requested delivery date was saved for these orders. Updates are processing." : getSmsChangeRequestedNextStepMessage();
            if (parsedIntent === "CONFIRM") responseMessage = withSmsOptOutFooter(`${responseMessage}\n\n${originalDeliveryGroupPolicyMessage(response.originalDates)}`);
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
            responseMessage = "MLD: We could not verify all orders for this response. Please use your latest delivery link or contact MLD.";
          }
        }
        await finishInboundMessage({ client, id: inbound.id, parsedIntent, matchStatus: "MATCHED", responseMessage, error, now });
        return result({ inboundMessageId: inbound.id, messageSid, parsedIntent, matchStatus: "MATCHED", responseMessage, writebackError: error });
      }
    }

    if (candidates.length > 1) {
      const responseMessage = getSmsAmbiguousReplyMessage();
      await markAmbiguousCandidates({ client, candidates, fromPhone, body, now });
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "AMBIGUOUS",
        responseMessage,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "AMBIGUOUS",
        responseMessage,
      });
    }

    let candidate = candidates[0];
    let responseMessage: string | null = null;
    let writebackJobId: string | null | undefined;
    let writebackError: string | null | undefined;

    const refreshResult = await currentStateRefresher({ client, candidate });
    if (!refreshResult.ok) {
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "MATCHED",
        deliveryConfirmationId: candidate.id,
        notificationEventId: candidate.notificationEventId,
        responseMessage: refreshResult.responseMessage,
        error: refreshResult.error,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "MATCHED",
        deliveryConfirmationId: candidate.id,
        notificationEventId: candidate.notificationEventId,
        responseMessage: refreshResult.responseMessage,
        writebackError: refreshResult.error,
      });
    }

    candidate = refreshResult.candidate;
    const blockMessage = smsCurrentStateBlockMessage(candidate, now);
    if (blockMessage) {
      await finishInboundMessage({
        client,
        id: inbound.id,
        parsedIntent,
        matchStatus: "MATCHED",
        deliveryConfirmationId: candidate.id,
        notificationEventId: candidate.notificationEventId,
        responseMessage: blockMessage,
        now,
      });
      return result({
        inboundMessageId: inbound.id,
        messageSid,
        parsedIntent,
        matchStatus: "MATCHED",
        deliveryConfirmationId: candidate.id,
        notificationEventId: candidate.notificationEventId,
        responseMessage: blockMessage,
      });
    }

    if (parsedIntent === "CONFIRM") {
      const confirmationResult = await applyConfirmation({
        client,
        candidate,
        body,
        normalizedBody,
        now,
        queueOptions: params.queueOptions,
      });
      responseMessage = confirmationResult.responseMessage;
      writebackJobId = confirmationResult.writebackJobId;
      writebackError = confirmationResult.error;
    } else if (parsedIntent === "CHANGE_REQUEST") {
      responseMessage = getSmsChangeRequestedNextStepMessage();
      await client.deliveryConfirmation.updateMany({
        where: { id: candidate.id, confirmedAt: null, requestedNewDateAt: null,
          status: { in: ["PENDING", "INCOMPLETE", "UNRECOGNIZED", "AWAITING_NEW_DATE", "CHANGE_REQUESTED"] } },
        data: {
          status: DeliveryConfirmationStatus.AWAITING_NEW_DATE,
          responseChannel: NotificationChannel.SMS,
          rawResponse: body,
          normalizedResponse: normalizedBody,
          changeRequestedAt: now,
          lastSmsResponseAt: now,
          lastSmsResponseBody: body,
        },
      });
    } else if (parsedIntent === "REQUESTED_DATE") {
      const requestedDateResult = await applyRequestedDate({
        client,
        candidate,
        body,
        now,
        queueOptions: params.queueOptions,
      });
      responseMessage = requestedDateResult.responseMessage;
      writebackJobId = requestedDateResult.writebackJobId;
      writebackError = requestedDateResult.error;
    } else if (isAwaitingNewDate(candidate.status)) {
      responseMessage = await applyInvalidDateResponse({
        client,
        candidate,
        body,
        normalizedBody,
        now,
      });
    } else {
      responseMessage = await applyUnrecognizedResponse({
        client,
        candidate,
        body,
        normalizedBody,
        now,
      });
    }

    await finishInboundMessage({
      client,
      id: inbound.id,
      parsedIntent,
      matchStatus: "MATCHED",
      deliveryConfirmationId: candidate.id,
      notificationEventId: candidate.notificationEventId,
      responseMessage,
      error: writebackError ?? null,
      now,
    });

    return result({
      inboundMessageId: inbound.id,
      messageSid,
      parsedIntent,
      matchStatus: "MATCHED",
      deliveryConfirmationId: candidate.id,
      notificationEventId: candidate.notificationEventId,
      responseMessage,
      writebackJobId,
      writebackError,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await finishInboundMessage({
      client,
      id: inbound.id,
      parsedIntent,
      matchStatus: "ERROR",
      responseMessage: null,
      error: message,
      now,
    });
    throw error;
  }
}
