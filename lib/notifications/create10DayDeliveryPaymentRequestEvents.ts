import { notificationLaunchBlockReason } from "./notificationLaunchEligibility";
import { notificationWarehouseLinesSelect, orderNotificationWarehouseBlock } from "./warehouseEligibility";
import { createUnsentEventRecovery, type UnsentEventRecoverySummary } from "./unsentEventRecovery";
import { paymentLifecycleBlockReason, paymentIsCleared } from "./paymentLifecycleEligibility";
import { render30DayDeliveryReminderSms, render30DayDeliveryReminderEmail } from "./deliveryReminder30Day";
import {
  getDeliveryGroupPaymentEvaluation,
  isMeaningfulDeliveryPaymentAmount,
  isEligibleDeliveryPaymentTerm,
  normalizeDeliveryPaymentTerms,
  type DeliveryGroupPaymentEvaluation,
} from "@/lib/delivery-payment/deliveryGroupPayment";
import { getDeliveryGroupReadiness } from "@/lib/delivery-readiness/orderLineReadiness";
import {
  importSalesOrdersForLineRequestedOn,
  type ImportSalesOrdersResult,
} from "@/lib/erp/importSalesOrders";
import {
  InternalOrderLifecycleStatus,
  NotificationActionType,
  NotificationEventStatus,
  NotificationIntervalType,
  Prisma,
} from "@/lib/generated/prisma/client";
import {
  attachDeliveryDetailsLinkToNotificationEvent,
  buildDeliveryDetailsLink,
  ensureDeliveryDetailsLink,
  markDeliveryDetailsLinkCreatedFromEvent,
} from "@/lib/notifications/deliveryDetailsLinks";
import {
  buildNotificationDedupeKey,
  dateFromKey,
  dateKey,
  DELIVERY_DATE_WEEKEND_SKIP_REASON,
  formatContactName,
  formatJobAddress,
  formatJobName,
  getDeliveryDateCustomerNotificationSkipReason,
  getNotificationTargetDate,
} from "@/lib/notifications/helpers";
import { selectNotificationChannelWithOptOutRepair } from "@/lib/notifications/contactOptInWritebackActions";
import {
  loadActiveNotificationOptOutAddresses,
  mergeNotificationOptOutAddresses,
} from "@/lib/notifications/notificationOptOutLookup";
import { getPaymentDeadlineDate } from "@/lib/notifications/paymentDeadlineBusinessDays";
import {
  render10DayDeliveryPaymentReminderEmail,
  render10DayDeliveryPaymentReminderSms,
} from "@/lib/notifications/deliveryPaymentReminder10Day";
import {
  evaluateAndRecordDeliveryTenDayConfirmation,
  hasQualifyingTenDayNotification,
  type DeliveryTenDayConfirmationEvaluationResult,
} from "@/lib/notifications/deliveryTenDayConfirmation";
import {
  FRESH_IMPORT_FAILED_SKIP_REASON,
  FRESH_IMPORT_NOT_REFRESHED_SKIP_REASON,
  getFreshImportFailedOrders,
  isFreshImportFailedOrder,
  isFreshImportNotRefreshedOrder,
} from "@/lib/notifications/freshDeliveryIntervalImport";
import { getActiveSalespersonContactMap } from "@/lib/notifications/salespersonContactCache";
import { prisma } from "@/lib/prisma";

export const DELIVERY_PAYMENT_REQUEST_10_DAY_INTERVAL_DAYS = 10;
export const DELIVERY_PAYMENT_REQUEST_10_DAY_REQUESTED_ON_TIME = "09:19:00.000Z";

export const DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS = {
  excludedOrderType: "excluded_order_type",
  confirmationIncomplete: "six_week_confirmation_incomplete",
  alreadyConfirmed: "one_week_confirmation_already_true",
  existingClearanceNotification: "payment_cleared_existing_notification",
  deliveryDateWeekend: DELIVERY_DATE_WEEKEND_SKIP_REASON,
  notConfirmedInAcumatica: "not_confirmed_in_acumatica",
  paymentTermsNotEligible: "payment_terms_not_eligible",
  missingOrderTotal: "missing_order_total",
  missingUnpaidBalance: "missing_unpaid_balance",
  noBalanceDue: "no_balance_due",
  noDeliverableItems: "no_deliverable_items",
  calculationBlocked: "payment_calculation_blocked",
  noAutomatedChannelAvailable: "no_automated_channel_available",
} as const;

export type DeliveryPaymentRequest10DaySkipReason =
  (typeof DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS)[keyof typeof DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS];

type DeliveryPaymentRequest10DayClient = Pick<
  typeof prisma,
  "orderDeliveryGroup" | "notificationEvent" | "deliveryDetailsLink"
> &
  Partial<Pick<typeof prisma, "deliveryGroupPaymentChargeAllocation" | "salespersonContact">>;

type DeliveryPaymentRequest10DayTargetGroup = Awaited<
  ReturnType<typeof find10DayDeliveryPaymentRequestTargetGroups>
>[number];

type PaymentEvaluationLoader = (
  deliveryGroupId: string
) => Promise<DeliveryGroupPaymentEvaluation>;

type ReadinessLoader = typeof getDeliveryGroupReadiness;
type ImportSalesOrdersLoader = typeof importSalesOrdersForLineRequestedOn;
type SalespersonContactMapLoader = typeof getActiveSalespersonContactMap;

export type DeliveryPaymentRequest10DayEventReport = {
  orderType: string;
  orderNumber: string;
  deliveryGroupId: string;
  deliveryDate: string;
  eventId: string | null;
  dedupeKey: string | null;
  status: string;
  selectedChannel: string | null;
  reasonSkipped: string | null;
  acumaticaConfirmVia: string | null;
  paymentTerms: string | null;
  paymentStatus: string | null;
  amountDueNowRounded: string | null;
  paymentDeadlineDate: string | null;
  detailsLinkCreated: boolean;
  detailsLinkReused: boolean;
  detailsLinkTokenPresent: boolean;
  detailsLinkUrl: string | null;
  subject: string | null;
  renderedMessagePreview: string;
  itemLineCount: number;
  tenDayConfirmationStatus?: string | null;
  tenDayConfirmationReason?: string | null;
  tenDayConfirmationJobId?: string | null;
  tenDayConfirmationMismatchReason?: string | null;
  tenDayConfirmationLocalConfirmed?: boolean;
};

export type Create10DayDeliveryPaymentRequestEventsSummary = UnsentEventRecoverySummary & {
  runDate: string;
  targetDeliveryDate: string;
  importRequestedOn: string;
  importResult: ImportSalesOrdersResult | null;
  targetDeliveryGroups: number;
  eligibleDeliveryGroups: number;
  deliveryGroupsSkippedWeekendDeliveryDate: number;
  deliveryGroupsSkippedIneligible: number;
  deliveryGroupsSkippedFailedImport: number;
  eventsCreated: number;
  eventsDeduped: number;
  eventsSkipped: number;
  eventsWouldCreate: number;
  scheduledEvents: number;
  scheduledByChannel: {
    SMS: number;
    EMAIL: number;
  };
  detailsLinksCreated: number;
  detailsLinksReused: number;
  paymentDueCount: number;
  weekendSkipped: boolean;
  dryRun: boolean;
  skippedReasons: Record<string, number>;
  failedImportExclusions: Array<{
    orderType: string | null;
    orderNumber: string;
    reason: string;
  }>;
  eventReports: DeliveryPaymentRequest10DayEventReport[];
};

export type Create10DayDeliveryPaymentRequestEventsOptions = {
  runDate?: Date | string;
  dryRun?: boolean;
  prismaClient?: DeliveryPaymentRequest10DayClient;
  importSalesOrders?: ImportSalesOrdersLoader;
  getPaymentEvaluation?: PaymentEvaluationLoader;
  getReadiness?: ReadinessLoader;
  getSalespersonContactMap?: SalespersonContactMapLoader;
};

function emptySummary(params: {
  runDate: string;
  targetDeliveryDate: string;
  importRequestedOn: string;
  dryRun: boolean;
}): Create10DayDeliveryPaymentRequestEventsSummary {
  return {
    recoveredEventIds: [],
    currentRunEligibleEventIds: [],
    runDate: params.runDate,
    targetDeliveryDate: params.targetDeliveryDate,
    importRequestedOn: params.importRequestedOn,
    importResult: null,
    targetDeliveryGroups: 0,
    eligibleDeliveryGroups: 0,
    deliveryGroupsSkippedWeekendDeliveryDate: 0,
    deliveryGroupsSkippedIneligible: 0,
    deliveryGroupsSkippedFailedImport: 0,
    eventsCreated: 0,
    eventsDeduped: 0,
    eventsSkipped: 0,
    eventsWouldCreate: 0,
    scheduledEvents: 0,
    scheduledByChannel: {
      SMS: 0,
      EMAIL: 0,
    },
    detailsLinksCreated: 0,
    detailsLinksReused: 0,
    paymentDueCount: 0,
    weekendSkipped: false,
    dryRun: params.dryRun,
    skippedReasons: {},
    failedImportExclusions: [],
    eventReports: [],
  };
}

function normalizeStatus(value: string | null | undefined) {
  return value?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
}

function isCompletedOrCancelledStatus(value: string | null | undefined) {
  return ["cancelled", "canceled", "completed", "closed"].includes(normalizeStatus(value));
}

function isBlockedLifecycleStatus(value: string | null | undefined) {
  const blockedStatuses = new Set<string>([
    InternalOrderLifecycleStatus.BLOCKED,
    InternalOrderLifecycleStatus.MANUAL_REVIEW,
    InternalOrderLifecycleStatus.COMPLETED,
    InternalOrderLifecycleStatus.CANCELLED,
  ]);
  return blockedStatuses.has(value ?? "");
}

function addSkippedReason(
  summary: Create10DayDeliveryPaymentRequestEventsSummary,
  reason: string
) {
  summary.skippedReasons[reason] = (summary.skippedReasons[reason] ?? 0) + 1;
}

function safeJobAddress(address: {
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
}) {
  return formatJobAddress(address) || "the job site";
}

function amountIsPositive(value: string | null | undefined) {
  return isMeaningfulDeliveryPaymentAmount(value);
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export function normalize10DayConfirmVia(value: unknown) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

export function requestedOnFor10DayTargetDate(targetDeliveryDate: Date | string) {
  return `${dateKey(targetDeliveryDate)}T${DELIVERY_PAYMENT_REQUEST_10_DAY_REQUESTED_ON_TIME}`;
}

export function is10DayDeliveryGroupEligible(group: DeliveryPaymentRequest10DayTargetGroup) {
  return !(
    isCompletedOrCancelledStatus(group.order.status) ||
    isCompletedOrCancelledStatus(group.status) ||
    isBlockedLifecycleStatus(group.order.internalLifecycleStatus)
  );
}

export function get10DayPaymentSkipReason(params: {
  hasOrderTotal: boolean;
  paymentTerms: string | null | undefined;
  unpaidBalance: unknown;
  paymentStatus: string | null | undefined;
  amountDueNowRounded: string | null | undefined;
  calculationWarnings?: string[];
  hasDeliverableItems?: boolean;
}): DeliveryPaymentRequest10DaySkipReason | null {
  if (!params.hasOrderTotal) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.missingOrderTotal;
  }

  if (!isEligibleDeliveryPaymentTerm(params.paymentTerms)) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.paymentTermsNotEligible;
  }

  if (params.unpaidBalance === null || params.unpaidBalance === undefined) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.missingUnpaidBalance;
  }

  if (params.paymentStatus === "calculation_blocked" || (params.calculationWarnings?.length ?? 0) > 0) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.calculationBlocked;
  }
  if (params.paymentStatus === "balance_due" && params.hasDeliverableItems === false) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.noDeliverableItems;
  }
  if (
    params.paymentStatus !== "balance_due" ||
    !amountIsPositive(params.amountDueNowRounded) ||
    (params.calculationWarnings?.length ?? 0) > 0
  ) {
    return DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.noBalanceDue;
  }

  return null;
}

export function get10DayFailedImportExclusions(importResult: ImportSalesOrdersResult) {
  return getFreshImportFailedOrders(importResult);
}

export function isOrderExcludedBy10DayFailedImport(params: {
  importResult: ImportSalesOrdersResult;
  orderType: string;
  orderNumber: string;
}) {
  return isFreshImportFailedOrder(params);
}

function validateRenderedMessage(params: {
  orderType: string;
  orderNumber: string;
  subject: string | null;
  renderedMessagePreview: string;
}) {
  const combined = [params.subject, params.renderedMessagePreview].filter(Boolean).join("\n");
  if (/\b(null|undefined)\b/i.test(combined) || /:\s*MAIN\s*$/m.test(combined)) {
    throw new Error(
      `Rendered 10-day payment request contains placeholder text order=${params.orderType} ${params.orderNumber}`
    );
  }
}

function tenDayConfirmationReport(
  result: DeliveryTenDayConfirmationEvaluationResult | null
) {
  return result
    ? {
        tenDayConfirmationStatus: result.acumaticaWritebackStatus,
        tenDayConfirmationReason: result.reason,
        tenDayConfirmationJobId: result.acumaticaWritebackJobId,
        tenDayConfirmationMismatchReason: result.mismatchReason,
        tenDayConfirmationLocalConfirmed: result.localConfirmed,
      }
    : {};
}

import { explicitDeliveryOrderWhere, assertExplicitDeliveryOrders } from "./explicitDeliveryRun";

export async function find10DayDeliveryPaymentRequestTargetGroups(
  targetDeliveryDate: Date | string,
  client: DeliveryPaymentRequest10DayClient = prisma
) {
  return client.orderDeliveryGroup.findMany({
    where: {
      ...explicitDeliveryOrderWhere(),
      deliveryDate: dateFromKey(targetDeliveryDate),
      isActive: true,
      deliveryGroupLines: { some: { isActive: true } },
    },
    orderBy: [{ orderNumber: "asc" }, { id: "asc" }],
    select: {
      id: true,
      orderId: true,
      orderType: true,
      orderNumber: true,
      deliveryDate: true,
      isActive: true,
      lineCount: true,
      lastSeenAt: true,
      status: true,
      order: {
        select: {
          lines: notificationWarehouseLinesSelect,
          id: true,
          orderType: true,
          orderNumber: true,
          status: true,
          internalLifecycleStatus: true,
          buyerGroup: true,
          confirmVia: true,
          confirmWith: true,
          acumaticaOneWeekConfirmed: true,
          salespersonNumber: true,
          customerDescription: true,
          locationDescription: true,
          locationId: true,
          turnInDate: true,
          total: {
            select: {
              paymentTerms: true,
              unpaidBalance: true,
              orderTotal: true,
            },
          },
          address: {
            select: {
              addressLine1: true,
              addressLine2: true,
              city: true,
              state: true,
              postalCode: true,
            },
          },
          contact: {
            select: {
              contactId: true,
              companyName: true,
              displayName: true,
              firstName: true,
              lastName: true,
              email: true,
              phone1: true,
              phone2: true,
              smsOptIn: true,
              emailOptIn: true,
              smsOptOuts: {
                where: { isActive: true },
                select: { phone: true },
              },
              emailOptOuts: {
                where: { isActive: true },
                select: { email: true },
              },
            },
          },
        },
      },
    },
  });
}

async function createSkippedEvent(params: {
  client: DeliveryPaymentRequest10DayClient;
  deliveryGroup: DeliveryPaymentRequest10DayTargetGroup;
  dedupeKey: string;
  reason: DeliveryPaymentRequest10DaySkipReason;
  dryRun: boolean;
}) {
  if (params.dryRun) {
    return null;
  }

  return params.client.notificationEvent.create({
    data: {
      orderId: params.deliveryGroup.order.id,
      deliveryGroupId: params.deliveryGroup.id,
      contactId: params.deliveryGroup.order.contact.contactId,
      orderType: params.deliveryGroup.order.orderType,
      orderNumber: params.deliveryGroup.order.orderNumber,
      deliveryDate: params.deliveryGroup.deliveryDate,
      intervalType: NotificationIntervalType.DAY_10,
      actionType: NotificationActionType.PAYMENT_REQUEST,
      dedupeKey: params.dedupeKey,
      selectedChannel: null,
      channelReason: params.reason,
      recipientEmail: null,
      recipientPhone: null,
      status: NotificationEventStatus.SKIPPED,
      reasonSkipped: params.reason,
      scheduledAt: null,
    },
    select: notificationEventSelect,
  });
}

const notificationEventSelect = {
  id: true,
  dedupeKey: true,
  intervalType: true,
  actionType: true,
  status: true,
  selectedChannel: true,
  reasonSkipped: true,
  detailsLinkId: true,
} as const;

export async function create10DayDeliveryPaymentRequestEvents(
  options: Create10DayDeliveryPaymentRequestEventsOptions = {}
): Promise<Create10DayDeliveryPaymentRequestEventsSummary> {
  const recovery = createUnsentEventRecovery(options.prismaClient ?? prisma, () => ({
    dryRun, targetDeliveryDate: targetDeliveryDate, importResult: summary.importResult,
  }));
  const client = recovery.client;
  const importSalesOrders = options.importSalesOrders ?? importSalesOrdersForLineRequestedOn;
  const loadPayment = options.getPaymentEvaluation ?? getDeliveryGroupPaymentEvaluation;
  const loadReadiness = options.getReadiness ?? getDeliveryGroupReadiness;
  const loadSalespersonContactMap =
    options.getSalespersonContactMap ?? getActiveSalespersonContactMap;
  const runDate = dateKey(options.runDate ?? new Date());
  const dryRun = options.dryRun ?? false;
  const targetDeliveryDate = dateKey(
    getNotificationTargetDate(runDate, DELIVERY_PAYMENT_REQUEST_10_DAY_INTERVAL_DAYS)
  );
  const importRequestedOn = requestedOnFor10DayTargetDate(targetDeliveryDate);
  const summary = emptySummary({
    runDate,
    targetDeliveryDate,
    importRequestedOn,
    dryRun,
  });

  const deliveryDateSkipReason = getDeliveryDateCustomerNotificationSkipReason(targetDeliveryDate);
  if (!deliveryDateSkipReason) {
    summary.importResult = await importSalesOrders(importRequestedOn);
    summary.failedImportExclusions = get10DayFailedImportExclusions(summary.importResult);
  }

  const deliveryGroups = await find10DayDeliveryPaymentRequestTargetGroups(
    targetDeliveryDate,
    client
  );
  summary.targetDeliveryGroups = deliveryGroups.length;
  assertExplicitDeliveryOrders(deliveryGroups);
  const activeOptOutAddresses = await loadActiveNotificationOptOutAddresses(client);

  const salespersonContactsByNumber = deliveryDateSkipReason
    ? new Map()
    : await loadSalespersonContactMap(
        deliveryGroups.map((deliveryGroup) => deliveryGroup.order.salespersonNumber),
        client
      );

  for (const deliveryGroup of deliveryGroups) {
    const order = deliveryGroup.order;
    const warehouseBlock = orderNotificationWarehouseBlock(order) ?? notificationLaunchBlockReason(order.turnInDate);
    if (warehouseBlock) {
      summary.deliveryGroupsSkippedIneligible += 1;
      addSkippedReason(summary, warehouseBlock);
      continue;
    }
    if (!is10DayDeliveryGroupEligible(deliveryGroup)) {
      summary.deliveryGroupsSkippedIneligible += 1;
      continue;
    }

    if (
      summary.importResult &&
      isOrderExcludedBy10DayFailedImport({
        importResult: summary.importResult,
        orderType: order.orderType,
        orderNumber: order.orderNumber,
      })
    ) {
      summary.deliveryGroupsSkippedFailedImport += 1;
      summary.eventsSkipped += 1;
      addSkippedReason(summary, FRESH_IMPORT_FAILED_SKIP_REASON);
      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: null,
        dedupeKey: null,
        status: "IMPORT_FAILED_EXCLUDED",
        selectedChannel: null,
        reasonSkipped: FRESH_IMPORT_FAILED_SKIP_REASON,
        acumaticaConfirmVia: normalize10DayConfirmVia(order.confirmVia),
        paymentTerms: normalizeDeliveryPaymentTerms(order.total?.paymentTerms ?? null),
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentDeadlineDate: null,
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview: "Fresh import failed for this order; stale DB data was not evaluated.",
        itemLineCount: 0,
      });
      continue;
    }

    if (
      summary.importResult &&
      isFreshImportNotRefreshedOrder({
        importResult: summary.importResult,
        orderType: order.orderType,
        orderNumber: order.orderNumber,
      })
    ) {
      summary.deliveryGroupsSkippedFailedImport += 1;
      summary.eventsSkipped += 1;
      addSkippedReason(summary, FRESH_IMPORT_NOT_REFRESHED_SKIP_REASON);
      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: null,
        dedupeKey: null,
        status: "IMPORT_NOT_REFRESHED_EXCLUDED",
        selectedChannel: null,
        reasonSkipped: FRESH_IMPORT_NOT_REFRESHED_SKIP_REASON,
        acumaticaConfirmVia: normalize10DayConfirmVia(order.confirmVia),
        paymentTerms: normalizeDeliveryPaymentTerms(order.total?.paymentTerms ?? null),
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentDeadlineDate: null,
        tenDayConfirmationStatus: null,
        tenDayConfirmationReason: null,
        tenDayConfirmationJobId: null,
        tenDayConfirmationMismatchReason: null,
        tenDayConfirmationLocalConfirmed: false,
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview:
          "Order was not refreshed by the current target-date ERP import; stale DB data was not evaluated.",
        itemLineCount: 0,
      });
      continue;
    }

    // Keep one interval slot across payment/catch-up purposes so reruns cannot send both.
    const dedupeKey = buildNotificationDedupeKey({
      orderType: order.orderType,
      orderNumber: order.orderNumber,
      deliveryDate: deliveryGroup.deliveryDate,
      intervalType: NotificationIntervalType.DAY_10,
      actionType: NotificationActionType.PAYMENT_REQUEST,
    });

    const existingEvent = await client.notificationEvent.findUnique({
      where: { dedupeKey },
      select: notificationEventSelect,
    });
    if (existingEvent) {
      summary.eventsDeduped += 1;
      if (deliveryDateSkipReason) {
        summary.deliveryGroupsSkippedWeekendDeliveryDate += 1;
        summary.eventsSkipped += 1;
        addSkippedReason(summary, deliveryDateSkipReason);

        if (!dryRun) {
          await client.notificationEvent.update({
            where: { id: existingEvent.id },
            data: {
              selectedChannel: null,
              channelReason: deliveryDateSkipReason,
              recipientEmail: null,
              recipientPhone: null,
              status: NotificationEventStatus.SKIPPED,
              reasonSkipped: deliveryDateSkipReason,
              scheduledAt: null,
              detailsLinkId: null,
            },
          });
        }
      }
      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: existingEvent.id,
        dedupeKey: existingEvent.dedupeKey,
        status: deliveryDateSkipReason ? NotificationEventStatus.SKIPPED : existingEvent.status,
        selectedChannel: deliveryDateSkipReason ? null : existingEvent.selectedChannel,
        reasonSkipped: deliveryDateSkipReason ?? existingEvent.reasonSkipped,
        acumaticaConfirmVia: normalize10DayConfirmVia(order.confirmVia),
        paymentTerms: normalizeDeliveryPaymentTerms(order.total?.paymentTerms ?? null),
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentDeadlineDate: null,
        detailsLinkCreated: false,
        detailsLinkReused: deliveryDateSkipReason ? false : Boolean(existingEvent.detailsLinkId),
        detailsLinkTokenPresent: deliveryDateSkipReason ? false : Boolean(existingEvent.detailsLinkId),
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview:
          deliveryDateSkipReason ?? existingEvent.reasonSkipped ?? "Existing event deduped.",
        itemLineCount: 0,
      });
      continue;
    }

    if (deliveryDateSkipReason) {
      summary.deliveryGroupsSkippedWeekendDeliveryDate += 1;
      await skipDeliveryGroup({
        summary,
        client,
        deliveryGroup,
        dedupeKey,
        reason: deliveryDateSkipReason,
        dryRun,
        acumaticaConfirmVia: normalize10DayConfirmVia(order.confirmVia),
        renderedMessagePreview: deliveryDateSkipReason,
      });
      continue;
    }

    const acumaticaConfirmVia = normalize10DayConfirmVia(order.confirmVia);
    const lifecycleBlock = paymentLifecycleBlockReason(order);
    if (lifecycleBlock) {
      await skipDeliveryGroup({
        summary,
        client,
        deliveryGroup,
        dedupeKey,
        reason: lifecycleBlock,
        dryRun,
        acumaticaConfirmVia: null,
        renderedMessagePreview:
          DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.notConfirmedInAcumatica,
      });
      continue;
    }

    const payment = options.getPaymentEvaluation
      ? await loadPayment(deliveryGroup.id)
      : await getDeliveryGroupPaymentEvaluation(deliveryGroup.id, client, {
          sourceInterval: NotificationIntervalType.DAY_10,
          allocateFreightDeliveryCharges: true,
          dryRun,
        });
    const paymentSkipReason = get10DayPaymentSkipReason({
      hasOrderTotal: Boolean(order.total),
      paymentTerms: order.total?.paymentTerms ?? null,
      unpaidBalance: order.total?.unpaidBalance,
      paymentStatus: payment.paymentStatus,
      amountDueNowRounded: payment.amountDueNowRounded,
      calculationWarnings: payment.calculationWarnings,
      hasDeliverableItems: payment.hasDeliverableItems,
    });

    const catchUpReminder = paymentIsCleared(payment);
    if (paymentSkipReason && !catchUpReminder) {
      const tenDayConfirmation =
        paymentSkipReason === DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.noBalanceDue
          ? await evaluateAndRecordDeliveryTenDayConfirmation({
              deliveryGroup,
              payment,
              sourceInterval: NotificationIntervalType.DAY_10,
              dryRun,
              prismaClient: client,
            })
          : null;
      await skipDeliveryGroup({
        summary,
        client,
        deliveryGroup,
        dedupeKey,
        reason: paymentSkipReason,
        dryRun,
        acumaticaConfirmVia,
        payment,
        tenDayConfirmation,
        renderedMessagePreview: paymentSkipReason,
      });
      continue;
    }

    if (catchUpReminder && await hasQualifyingTenDayNotification(deliveryGroup, client as typeof prisma)) {
      const tenDayConfirmation = await evaluateAndRecordDeliveryTenDayConfirmation({
        deliveryGroup, payment, sourceInterval: NotificationIntervalType.DAY_10, dryRun, prismaClient: client,
      });
      await skipDeliveryGroup({ summary, client, deliveryGroup, dedupeKey,
        reason: "payment_cleared_existing_notification", dryRun, acumaticaConfirmVia, payment,
        tenDayConfirmation, renderedMessagePreview: "Existing qualifying notification used for clearance; no extra reminder.",
      });
      continue;
    }
    const channelRepair = await selectNotificationChannelWithOptOutRepair({
      client,
      contact: order.contact,
      optOutState: mergeNotificationOptOutAddresses(activeOptOutAddresses, {
        activeSmsOptOutPhones: order.contact.smsOptOuts.map((optOut) => optOut.phone),
        activeEmailOptOutEmails: order.contact.emailOptOuts.map((optOut) => optOut.email),
      }),
    });
    const channel = channelRepair.channel;

    if (channel.selectedChannel === null) {
      await skipDeliveryGroup({
        summary,
        client,
        deliveryGroup,
        dedupeKey,
        reason: DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.noAutomatedChannelAvailable,
        dryRun,
        acumaticaConfirmVia,
        payment,
        renderedMessagePreview:
          DELIVERY_PAYMENT_REQUEST_10_DAY_SKIP_REASONS.noAutomatedChannelAvailable,
      });
      continue;
    }

    summary.eligibleDeliveryGroups += 1;
    if (!catchUpReminder) summary.paymentDueCount += 1;

    const contactName = formatContactName(order.contact);
    const jobName = formatJobName({
      customerDescription: order.customerDescription,
      locationId: order.locationId,
      locationDescription: order.locationDescription,
    });
    const jobAddress = safeJobAddress(order.address ?? {});
    const salespersonContact = order.salespersonNumber
      ? salespersonContactsByNumber.get(order.salespersonNumber) ?? null
      : null;
    const readiness = await loadReadiness(deliveryGroup.id);
    const paymentDeadlineDate = getPaymentDeadlineDate(deliveryGroup.deliveryDate);
    let detailsLinkUrl = "https://mld-delivery.example.test/delivery/details/dry-run";
    let detailsLinkCreated = false;
    let detailsLinkId: string | null = null;

    if (!dryRun) {
      const detailsLink = await ensureDeliveryDetailsLink(
        {
          orderId: order.id,
          orderDeliveryGroupId: deliveryGroup.id,
          deliveryDate: deliveryGroup.deliveryDate,
        },
        client
      );
      detailsLinkCreated = detailsLink.created;
      detailsLinkId = detailsLink.link.id;
      detailsLinkUrl = buildDeliveryDetailsLink(detailsLink.link.token);
      if (detailsLink.created) summary.detailsLinksCreated += 1;
      else summary.detailsLinksReused += 1;
    }

    const amountDueNowRounded = payment.amountDueNowRounded as string;
    const smsRenderer = catchUpReminder ? render30DayDeliveryReminderSms : render10DayDeliveryPaymentReminderSms;
    const emailRenderer = catchUpReminder ? render30DayDeliveryReminderEmail : render10DayDeliveryPaymentReminderEmail;
    const smsMessage = smsRenderer({
      paymentDue: false,
      orderNumber: order.orderNumber,
      contactName,
      buyerGroup: order.buyerGroup,
      jobName,
      jobAddress,
      deliveryDate: deliveryGroup.deliveryDate,
      detailsLink: detailsLinkUrl,
      amountDueNowRounded,
      paymentDeadlineDate,
      lines: readiness.lines,
      salespersonContact,
    });
    const emailMessage = emailRenderer({
      paymentDue: false,
      orderNumber: order.orderNumber,
      contactName,
      buyerGroup: order.buyerGroup,
      jobName,
      jobAddress,
      deliveryDate: deliveryGroup.deliveryDate,
      detailsLink: detailsLinkUrl,
      amountDueNowRounded,
      paymentDeadlineDate,
      lines: readiness.lines,
      salespersonContact,
    });
    const subject = channel.selectedChannel === "EMAIL" ? emailMessage.subject : null;
    const renderedMessagePreview =
      channel.selectedChannel === "EMAIL" ? emailMessage.body : smsMessage;

    validateRenderedMessage({
      orderType: order.orderType,
      orderNumber: order.orderNumber,
      subject,
      renderedMessagePreview,
    });

    if (dryRun) {
      summary.eventsWouldCreate += 1;
      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: null,
        dedupeKey,
        status: NotificationEventStatus.SCHEDULED,
        selectedChannel: channel.selectedChannel,
        reasonSkipped: null,
        acumaticaConfirmVia,
        paymentTerms: payment.paymentTerms,
        paymentStatus: payment.paymentStatus,
        amountDueNowRounded,
        paymentDeadlineDate,
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl,
        subject,
        renderedMessagePreview,
        itemLineCount: readiness.lines.length,
      });
      continue;
    }

    try {
      const event = await client.notificationEvent.create({
        data: {
          orderId: order.id,
          deliveryGroupId: deliveryGroup.id,
          contactId: order.contact.contactId,
          orderType: order.orderType,
          orderNumber: order.orderNumber,
          deliveryDate: deliveryGroup.deliveryDate,
          intervalType: NotificationIntervalType.DAY_10,
          actionType: catchUpReminder ? NotificationActionType.DELIVERY_REMINDER : NotificationActionType.PAYMENT_REQUEST,
          dedupeKey,
          selectedChannel: channel.selectedChannel,
          channelReason: channel.channelReason,
          recipientEmail: channel.selectedChannel === "EMAIL" ? channel.recipientEmail : null,
          recipientPhone: channel.selectedChannel === "SMS" ? channel.recipientPhone : null,
          status: NotificationEventStatus.SCHEDULED,
          reasonSkipped: null,
          scheduledAt: dateFromKey(runDate),
          detailsLinkId,
        },
        select: notificationEventSelect,
      });

      if (detailsLinkId) {
        await attachDeliveryDetailsLinkToNotificationEvent(
          { notificationEventId: event.id, detailsLinkId },
          client
        );
        await markDeliveryDetailsLinkCreatedFromEvent(
          { detailsLinkId, notificationEventId: event.id },
          client
        );
      }

      summary.eventsCreated += 1;
      summary.scheduledEvents += 1;
      if (event.selectedChannel === "SMS") summary.scheduledByChannel.SMS += 1;
      if (event.selectedChannel === "EMAIL") summary.scheduledByChannel.EMAIL += 1;

      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: event.id,
        dedupeKey: event.dedupeKey,
        status: event.status,
        selectedChannel: event.selectedChannel,
        reasonSkipped: event.reasonSkipped,
        acumaticaConfirmVia,
        paymentTerms: payment.paymentTerms,
        paymentStatus: payment.paymentStatus,
        amountDueNowRounded,
        paymentDeadlineDate,
        detailsLinkCreated,
        detailsLinkReused: !detailsLinkCreated,
        detailsLinkTokenPresent: Boolean(detailsLinkId),
        detailsLinkUrl,
        subject,
        renderedMessagePreview,
        itemLineCount: readiness.lines.length,
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      summary.eventsDeduped += 1;
    }
  }

  summary.eventsCreated -= recovery.replacedEventIds.length;
  summary.recoveredEventIds = recovery.recoveredEventIds;
  summary.currentRunEligibleEventIds = recovery.currentRunEligibleEventIds;
  return summary;
}

async function skipDeliveryGroup(params: {
  summary: Create10DayDeliveryPaymentRequestEventsSummary;
  client: DeliveryPaymentRequest10DayClient;
  deliveryGroup: DeliveryPaymentRequest10DayTargetGroup;
  dedupeKey: string;
  reason: DeliveryPaymentRequest10DaySkipReason;
  dryRun: boolean;
  acumaticaConfirmVia: string | null;
  payment?: DeliveryGroupPaymentEvaluation | null;
  tenDayConfirmation?: DeliveryTenDayConfirmationEvaluationResult | null;
  renderedMessagePreview: string;
}) {
  params.summary.eventsSkipped += 1;
  params.summary.eventsWouldCreate += params.dryRun ? 1 : 0;
  addSkippedReason(params.summary, params.reason);

  let skippedEventId: string | null = null;
  try {
    const skippedEvent = await createSkippedEvent({
      client: params.client,
      deliveryGroup: params.deliveryGroup,
      dedupeKey: params.dedupeKey,
      reason: params.reason,
      dryRun: params.dryRun,
    });
    if (skippedEvent) {
      params.summary.eventsCreated += 1;
      skippedEventId = skippedEvent.id;
    }
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    params.summary.eventsDeduped += 1;
  }

  const order = params.deliveryGroup.order;
  params.summary.eventReports.push({
    orderType: order.orderType,
    orderNumber: order.orderNumber,
    deliveryGroupId: params.deliveryGroup.id,
    deliveryDate: dateKey(params.deliveryGroup.deliveryDate),
    eventId: skippedEventId,
    dedupeKey: params.dedupeKey,
    status: NotificationEventStatus.SKIPPED,
    selectedChannel: null,
    reasonSkipped: params.reason,
    acumaticaConfirmVia: params.acumaticaConfirmVia,
    paymentTerms:
      params.payment?.paymentTerms ?? normalizeDeliveryPaymentTerms(order.total?.paymentTerms ?? null),
    paymentStatus: params.payment?.paymentStatus ?? null,
    amountDueNowRounded: params.payment?.amountDueNowRounded ?? null,
    paymentDeadlineDate: null,
    detailsLinkCreated: false,
    detailsLinkReused: false,
    detailsLinkTokenPresent: false,
    detailsLinkUrl: null,
    subject: null,
    renderedMessagePreview: params.renderedMessagePreview,
    itemLineCount: 0,
    ...tenDayConfirmationReport(params.tenDayConfirmation ?? null),
  });
}

