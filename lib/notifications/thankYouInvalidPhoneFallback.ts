import { NotificationAttemptStatus, NotificationEventStatus, type PrismaClient } from "../generated/prisma/client";
import { loadActiveNotificationOptOutAddresses } from "./notificationOptOutLookup";
import { normalizeEmailForOptOut } from "./notificationAddressNormalization";
import { DeliveryNotificationProviderError, type DeliveryNotificationProviderResult } from "./deliveryNotificationProviders";
import { classifyProviderFailure } from "./providerOutcome";

export function isInvalidSmsNumberRejection(error: unknown) {
  return error instanceof DeliveryNotificationProviderError && error.provider === "twilio" &&
    error.providerCode === "21211" && error.httpStatus === 400 && !error.externalMessageId &&
    classifyProviderFailure(error).kind === "REJECTED";
}

type FallbackResult = { outcome: "submitted" | "failed" | "reconciliation_required" | "unavailable";
  reason: string; attemptId?: string; provider?: string; externalMessageIdPresent?: boolean };

// The original event remains PENDING between the failed SMS and the email claim.
export async function sendThankYouInvalidPhoneEmailFallback(params: {
  client: PrismaClient; eventId: string; contactId: string;
  sendEmail: (to: string, attemptId: string) => Promise<DeliveryNotificationProviderResult>;
}): Promise<FallbackResult> {
  const { client, eventId } = params;
  const contact = await client.contact.findUnique({ where: { contactId: params.contactId } });
  const email = contact?.email?.trim();
  if (!contact?.emailOptIn || !email || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
    return { outcome: "unavailable", reason: "invalid_sms_number_no_eligible_email" };
  }
  const optOuts = await loadActiveNotificationOptOutAddresses(client);
  if (optOuts.activeEmailOptOutEmails.some(value => normalizeEmailForOptOut(value) === normalizeEmailForOptOut(email))) {
    return { outcome: "unavailable", reason: "invalid_sms_number_email_opted_out" };
  }
  const attempt = await client.$transaction(async tx => {
    const claimed = await tx.orderThankYouEvent.updateMany({ where: { id: eventId, status: NotificationEventStatus.PENDING,
      firstSentAt: null, attempts: { none: { status: { in: [NotificationAttemptStatus.CREATED,
        NotificationAttemptStatus.SUBMITTED, NotificationAttemptStatus.DELIVERED] } } } },
      data: { selectedChannel: "EMAIL", recipientEmail: email, channelReason: "invalid_sms_number_email_fallback" } });
    if (!claimed.count) return null;
    const latest = await tx.orderThankYouAttempt.findFirst({ where: { orderThankYouEventId: eventId },
      orderBy: { attemptNumber: "desc" }, select: { attemptNumber: true } });
    return tx.orderThankYouAttempt.create({ data: { orderThankYouEventId: eventId,
      attemptNumber: (latest?.attemptNumber ?? 0) + 1, channel: "EMAIL", recipient: email,
      realSmsOptIn: contact.smsOptIn, realEmailOptIn: contact.emailOptIn } });
  });
  if (!attempt) return { outcome: "reconciliation_required", reason: "invalid_sms_email_fallback_not_claimable" };
  let accepted = false;
  try {
    const result = await params.sendEmail(email, attempt.id);
    accepted = true;
    const now = new Date();
    await client.$transaction([
      client.orderThankYouAttempt.update({ where: { id: attempt.id }, data: {
        status: NotificationAttemptStatus.SUBMITTED, provider: result.provider, success: true,
        providerCode: result.providerCode, httpStatus: result.httpStatus,
        externalMessageId: result.externalMessageId, sentAt: now } }),
      client.orderThankYouEvent.update({ where: { id: eventId }, data: {
        status: NotificationEventStatus.SENT, provider: result.provider,
        externalMessageId: result.externalMessageId, firstSentAt: now, reasonFailed: null } }),
    ]);
    return { outcome: "submitted", reason: "invalid_sms_number_email_fallback_submitted", attemptId: attempt.id,
      provider: result.provider, externalMessageIdPresent: Boolean(result.externalMessageId) };
  } catch (error) {
    const failure = classifyProviderFailure(error);
    if (accepted || failure.kind === "UNKNOWN" || (error instanceof DeliveryNotificationProviderError && error.externalMessageId)) {
      return { outcome: "reconciliation_required", reason: accepted ? "email_accepted_persistence_uncertain" : "email_outcome_unknown_reconcile_before_retry", attemptId: attempt.id };
    }
    const providerError = error instanceof DeliveryNotificationProviderError ? error : null;
    const reason = error instanceof Error ? error.message : String(error);
    try {
      await client.orderThankYouAttempt.update({ where: { id: attempt.id }, data: {
        status: NotificationAttemptStatus.FAILED, provider: providerError?.provider,
        providerCode: providerError?.providerCode, httpStatus: providerError?.httpStatus,
        errorMessage: `[provider_failure:${failure.kind}] ${reason}`.slice(0, 1024) } });
    } catch {
      return { outcome: "reconciliation_required", reason: "email_rejection_persistence_uncertain", attemptId: attempt.id };
    }
    return { outcome: "failed", reason: reason.slice(0, 1024), attemptId: attempt.id };
  }
}
