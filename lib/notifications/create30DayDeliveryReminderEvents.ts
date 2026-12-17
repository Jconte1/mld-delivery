import { notificationLaunchBlockReason } from "./notificationLaunchEligibility";
import { notificationWarehouseLinesSelect, orderNotificationWarehouseBlock } from "./warehouseEligibility";
import { getDeliveryGroupPaymentEvaluation } from "@/lib/delivery-payment/deliveryGroupPayment";
import { paymentLifecycleBlockReason } from "./paymentLifecycleEligibility";
import { getDeliveryGroupReadiness } from "@/lib/delivery-readiness/orderLineReadiness";
import { createUnsentEventRecovery, type UnsentEventRecoverySummary } from "./unsentEventRecovery";
import { originalDeliveryPolicyMessage } from "./originalConfirmedDeliveryDate";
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
import {
  render30DayDeliveryReminderEmail,
  render30DayDeliveryReminderSms,
} from "@/lib/notifications/deliveryReminder30Day";
import {
  evaluateAndRecordDeliveryTenDayConfirmation,
  type DeliveryTenDayConfirmationEvaluationResult,
} from "@/lib/notifications/deliveryTenDayConfirmation";
import {
  FRESH_IMPORT_FAILED_SKIP_REASON,
  FRESH_IMPORT_NOT_REFRESHED_SKIP_REASON,
  getFreshImportFailedOrders,
  isFreshImportFailedOrder,
  isFreshImportNotRefreshedOrder,
  type FreshImportFailedOrder,
} from "@/lib/notifications/freshDeliveryIntervalImport";
import { getActiveSalespersonContactMap } from "@/lib/notifications/salespersonContactCache";
import {
  deliveryOrderScopeReport,
  filterByDeliveryOrderScope,
  type DeliveryOrderScope,
  type DeliveryOrderScopeReport,
} from "@/lib/notifications/orderScope";
import { prisma } from "@/lib/prisma";

export const DELIVERY_REMINDER_30_DAY_INTERVAL_DAYS = 30;
export const DELIVERY_REMINDER_30_DAY_REQUESTED_ON_TIME = "09:19:00.000Z";
export const DELIVERY_REMINDER_30_DAY_NOT_CONFIRMED_REASON =
  "not_confirmed_in_acumatica";

export type ConfirmedDeliveryReminderIntervalType =
  | typeof NotificationIntervalType.DAY_30
  | typeof NotificationIntervalType.DAY_14;

type DeliveryReminder30DayClient = Pick<
  typeof prisma,
  "orderDeliveryGroup" | "notificationEvent" | "deliveryDetailsLink"
> &
  Partial<Pick<typeof prisma, "deliveryGroupPaymentChargeAllocation" | "salespersonContact">>;

export type DeliveryReminder30DayEventReport = {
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
  detailsLinkCreated: boolean;
  detailsLinkReused: boolean;
  detailsLinkTokenPresent: boolean;
  detailsLinkUrl: string | null;
  subject: string | null;
  renderedMessagePreview: string;
  itemLineCount: number;
  paymentStatus: string | null;
  amountDueNowRounded: string | null;
  paymentReminderApplies: boolean;
  tenDayConfirmationStatus?: string | null;
  tenDayConfirmationReason?: string | null;
  tenDayConfirmationJobId?: string | null;
  tenDayConfirmationMismatchReason?: string | null;
  tenDayConfirmationLocalConfirmed?: boolean;
};

export type Create30DayDeliveryReminderEventsSummary = UnsentEventRecoverySummary & {
  runDate: string;
  targetDeliveryDate: string;
  importRequestedOn: string;
  importResult: ImportSalesOrdersResult | null;
  targetDeliveryGroups: number;
  eligibleDeliveryGroups: number;
  deliveryGroupsSkippedWeekendDeliveryDate: number;
  deliveryGroupsSkippedIneligible: number;
  deliveryGroupsSkippedFailedImport: number;
  deliveryGroupsSkippedNotRefreshed: number;
  deliveryGroupsSkippedNotConfirmedInAcumatica: number;
  deliveryGroupsSkippedNoChannel: number;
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
  orderScope: DeliveryOrderScopeReport;
  skippedReasons: Record<string, number>;
  failedImportExclusions: FreshImportFailedOrder[];
  eventReports: DeliveryReminder30DayEventReport[];
};

export type Create30DayDeliveryReminderEventsOptions = {
  runDate?: Date | string;
  dryRun?: boolean;
  now?: Date;
  prismaClient?: DeliveryReminder30DayClient;
  orderScope?: DeliveryOrderScope | null;
  importSalesOrders?: typeof importSalesOrdersForLineRequestedOn;
  getReadiness?: typeof getDeliveryGroupReadiness;
  getPaymentEvaluation?: typeof getDeliveryGroupPaymentEvaluation;
  getSalespersonContactMap?: typeof getActiveSalespersonContactMap;
};

export type CreateConfirmedDeliveryReminderEventsOptions =
  Create30DayDeliveryReminderEventsOptions & {
    intervalType: ConfirmedDeliveryReminderIntervalType;
    intervalDays: number;
  };

type DeliveryReminder30DayTargetGroup = Awaited<
  ReturnType<typeof find30DayDeliveryReminderTargetGroups>
>[number];

function emptySummary(params: {
  runDate: string;
  targetDeliveryDate: string;
  importRequestedOn: string;
  dryRun: boolean;
}): Create30DayDeliveryReminderEventsSummary {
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
    deliveryGroupsSkippedNotRefreshed: 0,
    deliveryGroupsSkippedNotConfirmedInAcumatica: 0,
    deliveryGroupsSkippedNoChannel: 0,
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
    orderScope: deliveryOrderScopeReport({
      scope: null,
      unscopedCount: 0,
      scopedCount: 0,
    }),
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

function addSkippedReason(summary: Create30DayDeliveryReminderEventsSummary, reason: string) {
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

function amountIsMeaningful(value: string | null | undefined) {
  if (!value) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 2;
}

function paymentReminderApplies(
  payment: Awaited<ReturnType<typeof getDeliveryGroupPaymentEvaluation>>
) {
  return (
    payment.paymentStatus === "balance_due" &&
    payment.hasDeliverableItems !== false &&
    amountIsMeaningful(payment.amountDueNowRounded) &&
    payment.calculationWarnings.length === 0
  );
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

function validateRenderedMessage(params: {
  orderType: string;
  orderNumber: string;
  subject: string | null;
  renderedMessagePreview: string;
}) {
  const combined = [params.subject, params.renderedMessagePreview].filter(Boolean).join("\n");
  if (/\b(null|undefined)\b/i.test(combined) || /:\s*MAIN\s*$/m.test(combined)) {
    throw new Error(
      `Rendered 30-day message contains placeholder text order=${params.orderType} ${params.orderNumber}`
    );
  }
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export function normalize30DayConfirmVia(value: unknown) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

export function requestedOnFor30DayTargetDate(targetDeliveryDate: Date | string) {
  return `${dateKey(targetDeliveryDate)}T${DELIVERY_REMINDER_30_DAY_REQUESTED_ON_TIME}`;
}

export function requestedOnForConfirmedDeliveryReminderTargetDate(
  targetDeliveryDate: Date | string
) {
  return requestedOnFor30DayTargetDate(targetDeliveryDate);
}

export function is30DayDeliveryGroupEligible(group: DeliveryReminder30DayTargetGroup) {
  return !(
    isCompletedOrCancelledStatus(group.order.status) ||
    isCompletedOrCancelledStatus(group.status) ||
    isBlockedLifecycleStatus(group.order.internalLifecycleStatus)
  );
}

import { explicitDeliveryOrderWhere } from "./explicitDeliveryRun";

export async function find30DayDeliveryReminderTargetGroups(
  targetDeliveryDate: Date | string,
  client: DeliveryReminder30DayClient = prisma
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
          originalConfirmedDeliveryDate: true,
          customerDescription: true,
          locationDescription: true,
          locationId: true,
          turnInDate: true,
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
  client: DeliveryReminder30DayClient;
  deliveryGroup: DeliveryReminder30DayTargetGroup;
  dedupeKey: string;
  intervalType: ConfirmedDeliveryReminderIntervalType;
  reason: string;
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
      intervalType: params.intervalType,
      actionType: NotificationActionType.DELIVERY_REMINDER,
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

export async function create30DayDeliveryReminderEvents(
  options: Create30DayDeliveryReminderEventsOptions = {}
): Promise<Create30DayDeliveryReminderEventsSummary> {
  return createConfirmedDeliveryReminderEvents({
    ...options,
    intervalType: NotificationIntervalType.DAY_30,
    intervalDays: DELIVERY_REMINDER_30_DAY_INTERVAL_DAYS,
  });
}

export async function createConfirmedDeliveryReminderEvents(
  options: CreateConfirmedDeliveryReminderEventsOptions
): Promise<Create30DayDeliveryReminderEventsSummary> {
  const recovery = createUnsentEventRecovery(options.prismaClient ?? prisma, () => ({
    dryRun, targetDeliveryDate: targetDeliveryDate, importResult: summary.importResult,
  }));
  const client = recovery.client;
  const runDate = dateKey(options.runDate ?? new Date());
  const dryRun = options.dryRun ?? false;
  const targetDeliveryDate = dateKey(getNotificationTargetDate(runDate, options.intervalDays));
  const importRequestedOn = requestedOnForConfirmedDeliveryReminderTargetDate(targetDeliveryDate);
  const summary = emptySummary({
    runDate,
    targetDeliveryDate,
    importRequestedOn,
    dryRun,
  });

  const deliveryDateSkipReason = getDeliveryDateCustomerNotificationSkipReason(targetDeliveryDate);
  if (!deliveryDateSkipReason) {
    summary.importResult = await (options.importSalesOrders ?? importSalesOrdersForLineRequestedOn)(importRequestedOn);
    summary.failedImportExclusions = getFreshImportFailedOrders(summary.importResult);
  }

  const unscopedDeliveryGroups = await find30DayDeliveryReminderTargetGroups(targetDeliveryDate, client);
  const deliveryGroups = filterByDeliveryOrderScope(
    unscopedDeliveryGroups,
    options.orderScope
  );
  summary.orderScope = deliveryOrderScopeReport({
    scope: options.orderScope,
    unscopedCount: unscopedDeliveryGroups.length,
    scopedCount: deliveryGroups.length,
  });
  summary.targetDeliveryGroups = deliveryGroups.length;
  const activeOptOutAddresses = await loadActiveNotificationOptOutAddresses(client);

  const salespersonContactsByNumber = deliveryDateSkipReason
    ? new Map()
    : await (options.getSalespersonContactMap ?? getActiveSalespersonContactMap)(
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
    if (!is30DayDeliveryGroupEligible(deliveryGroup)) {
      summary.deliveryGroupsSkippedIneligible += 1;
      continue;
    }

    if (
      summary.importResult &&
      isFreshImportFailedOrder({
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
        acumaticaConfirmVia: normalize30DayConfirmVia(order.confirmVia),
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview: "Fresh import failed for this order; stale DB data was not evaluated.",
        itemLineCount: 0,
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentReminderApplies: false,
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
      summary.deliveryGroupsSkippedNotRefreshed += 1;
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
        acumaticaConfirmVia: normalize30DayConfirmVia(order.confirmVia),
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview:
          "Order was not refreshed by the current target-date ERP import; stale DB data was not evaluated.",
        itemLineCount: 0,
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentReminderApplies: false,
      });
      continue;
    }

    const dedupeKey = buildNotificationDedupeKey({
      orderType: order.orderType,
      orderNumber: order.orderNumber,
      deliveryDate: deliveryGroup.deliveryDate,
      intervalType: options.intervalType,
      actionType: NotificationActionType.DELIVERY_REMINDER,
    });

    const existingEvent = await client.notificationEvent.findUnique({
      where: { dedupeKey },
      select: notificationEventSelect,
    });
    if (existingEvent) {
      summary.eventsDeduped += 1;
      const alreadyOneWeekConfirmed =
        options.intervalType === NotificationIntervalType.DAY_14 &&
        order.acumaticaOneWeekConfirmed === true;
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
        status:
          deliveryDateSkipReason || alreadyOneWeekConfirmed
            ? NotificationEventStatus.SKIPPED
            : existingEvent.status,
        selectedChannel:
          deliveryDateSkipReason || alreadyOneWeekConfirmed
            ? null
            : existingEvent.selectedChannel,
        reasonSkipped:
          deliveryDateSkipReason ??
          (alreadyOneWeekConfirmed ? "one_week_confirmation_already_true" : existingEvent.reasonSkipped),
        acumaticaConfirmVia: normalize30DayConfirmVia(order.confirmVia),
        detailsLinkCreated: false,
        detailsLinkReused:
          deliveryDateSkipReason || alreadyOneWeekConfirmed
            ? false
            : Boolean(existingEvent.detailsLinkId),
        detailsLinkTokenPresent:
          deliveryDateSkipReason || alreadyOneWeekConfirmed
            ? false
            : Boolean(existingEvent.detailsLinkId),
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview:
          deliveryDateSkipReason ??
          (alreadyOneWeekConfirmed
            ? "one_week_confirmation_already_true"
            : existingEvent.reasonSkipped ?? "Existing event deduped."),
        itemLineCount: 0,
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentReminderApplies: false,
      });
      continue;
    }

    if (deliveryDateSkipReason) {
      summary.deliveryGroupsSkippedWeekendDeliveryDate += 1;
      summary.eventsSkipped += 1;
      summary.eventsWouldCreate += dryRun ? 1 : 0;
      addSkippedReason(summary, deliveryDateSkipReason);

      try {
        const skippedEvent = await createSkippedEvent({
          client,
          deliveryGroup,
          dedupeKey,
          intervalType: options.intervalType,
          reason: deliveryDateSkipReason,
          dryRun,
        });
        if (skippedEvent) summary.eventsCreated += 1;

        summary.eventReports.push({
          orderType: order.orderType,
          orderNumber: order.orderNumber,
          deliveryGroupId: deliveryGroup.id,
          deliveryDate: dateKey(deliveryGroup.deliveryDate),
          eventId: skippedEvent?.id ?? null,
          dedupeKey,
          status: NotificationEventStatus.SKIPPED,
          selectedChannel: null,
          reasonSkipped: deliveryDateSkipReason,
          acumaticaConfirmVia: normalize30DayConfirmVia(order.confirmVia),
          detailsLinkCreated: false,
          detailsLinkReused: false,
          detailsLinkTokenPresent: false,
          detailsLinkUrl: null,
          subject: null,
          renderedMessagePreview: deliveryDateSkipReason,
          itemLineCount: 0,
          paymentStatus: null,
          amountDueNowRounded: null,
          paymentReminderApplies: false,
        });
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        summary.eventsDeduped += 1;
      }

      continue;
    }

    summary.eligibleDeliveryGroups += 1;

    const acumaticaConfirmVia = normalize30DayConfirmVia(order.confirmVia);
    const lifecycleBlock = options.intervalType === NotificationIntervalType.DAY_14
      ? paymentLifecycleBlockReason(order) : null;
    if (!acumaticaConfirmVia || lifecycleBlock) {
      const reason = lifecycleBlock ?? DELIVERY_REMINDER_30_DAY_NOT_CONFIRMED_REASON;
      summary.deliveryGroupsSkippedNotConfirmedInAcumatica += 1;
      summary.eventsSkipped += 1;
      summary.eventsWouldCreate += dryRun ? 1 : 0;
      addSkippedReason(summary, reason);

      try {
        const skippedEvent = await createSkippedEvent({
          client,
          deliveryGroup,
          dedupeKey,
          intervalType: options.intervalType,
          reason,
          dryRun,
        });
        if (skippedEvent) summary.eventsCreated += 1;

        summary.eventReports.push({
          orderType: order.orderType,
          orderNumber: order.orderNumber,
          deliveryGroupId: deliveryGroup.id,
          deliveryDate: dateKey(deliveryGroup.deliveryDate),
          eventId: skippedEvent?.id ?? null,
          dedupeKey,
          status: NotificationEventStatus.SKIPPED,
          selectedChannel: null,
          reasonSkipped: reason,
          acumaticaConfirmVia: null,
          detailsLinkCreated: false,
          detailsLinkReused: false,
          detailsLinkTokenPresent: false,
          detailsLinkUrl: null,
          subject: null,
          renderedMessagePreview: reason,
          itemLineCount: 0,
          paymentStatus: null,
          amountDueNowRounded: null,
          paymentReminderApplies: false,
        });
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        summary.eventsDeduped += 1;
      }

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
    const shouldSkipForNoChannel = channel.selectedChannel === null;
    if (shouldSkipForNoChannel) {
      summary.deliveryGroupsSkippedNoChannel += 1;
      summary.eventsSkipped += 1;
      summary.eventsWouldCreate += dryRun ? 1 : 0;
      addSkippedReason(summary, channel.channelReason);

      let skippedEventId: string | null = null;
      try {
        const skippedEvent = await createSkippedEvent({
          client,
          deliveryGroup,
          dedupeKey,
          intervalType: options.intervalType,
          reason: channel.channelReason,
          dryRun,
        });
        if (skippedEvent) {
          summary.eventsCreated += 1;
          skippedEventId = skippedEvent.id;
        }
      } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;
        summary.eventsDeduped += 1;
      }

      summary.eventReports.push({
        orderType: order.orderType,
        orderNumber: order.orderNumber,
        deliveryGroupId: deliveryGroup.id,
        deliveryDate: dateKey(deliveryGroup.deliveryDate),
        eventId: skippedEventId,
        dedupeKey,
        status: NotificationEventStatus.SKIPPED,
        selectedChannel: null,
        reasonSkipped: channel.channelReason,
        acumaticaConfirmVia,
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl: null,
        subject: null,
        renderedMessagePreview: channel.channelReason,
        itemLineCount: 0,
        paymentStatus: null,
        amountDueNowRounded: null,
        paymentReminderApplies: false,
      });
      continue;
    }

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
    const readiness = await (options.getReadiness ?? getDeliveryGroupReadiness)(deliveryGroup.id);
    const payment = await (options.getPaymentEvaluation ?? getDeliveryGroupPaymentEvaluation)(
      deliveryGroup.id,
      client,
      options.intervalType === NotificationIntervalType.DAY_14
        ? {
            sourceInterval: NotificationIntervalType.DAY_14,
            allocateFreightDeliveryCharges: true,
            dryRun,
          }
        : undefined
    );
    const showPaymentReminder = paymentReminderApplies(payment);
    const tenDayConfirmation =
      options.intervalType === NotificationIntervalType.DAY_14
        ? await evaluateAndRecordDeliveryTenDayConfirmation({
            deliveryGroup,
            payment,
            sourceInterval: NotificationIntervalType.DAY_14,
            dryRun,
            prismaClient: client,
          })
        : null;
    if (showPaymentReminder) summary.paymentDueCount += 1;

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

    const smsMessage = render30DayDeliveryReminderSms({
      orderNumber: order.orderNumber,
      contactName,
      buyerGroup: order.buyerGroup,
      jobName,
      jobAddress,
      deliveryDate: deliveryGroup.deliveryDate,
      detailsLink: detailsLinkUrl,
      paymentDue: showPaymentReminder,
      originalDeliveryPolicy: originalDeliveryPolicyMessage(order.originalConfirmedDeliveryDate),
      amountDueNowRounded: payment.amountDueNowRounded,
      lines: readiness.lines,
      salespersonContact,
    });
    const emailMessage = render30DayDeliveryReminderEmail({
      orderNumber: order.orderNumber,
      contactName,
      buyerGroup: order.buyerGroup,
      jobName,
      jobAddress,
      deliveryDate: deliveryGroup.deliveryDate,
      detailsLink: detailsLinkUrl,
      paymentDue: showPaymentReminder,
      originalDeliveryPolicy: originalDeliveryPolicyMessage(order.originalConfirmedDeliveryDate),
      amountDueNowRounded: payment.amountDueNowRounded,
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
        detailsLinkCreated: false,
        detailsLinkReused: false,
        detailsLinkTokenPresent: false,
        detailsLinkUrl,
        subject,
        renderedMessagePreview,
        itemLineCount: readiness.lines.length,
        paymentStatus: payment.paymentStatus,
        amountDueNowRounded: payment.amountDueNowRounded,
        paymentReminderApplies: showPaymentReminder,
        ...tenDayConfirmationReport(tenDayConfirmation),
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
          intervalType: options.intervalType,
          actionType: NotificationActionType.DELIVERY_REMINDER,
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
        detailsLinkCreated,
        detailsLinkReused: !detailsLinkCreated,
        detailsLinkTokenPresent: Boolean(detailsLinkId),
        detailsLinkUrl,
        subject,
        renderedMessagePreview,
        itemLineCount: readiness.lines.length,
        paymentStatus: payment.paymentStatus,
        amountDueNowRounded: payment.amountDueNowRounded,
        paymentReminderApplies: showPaymentReminder,
        ...tenDayConfirmationReport(tenDayConfirmation),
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
