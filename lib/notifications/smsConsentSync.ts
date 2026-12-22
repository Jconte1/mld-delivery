import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "../generated/prisma/client";
import { enqueueContactOptInWriteback, type EnqueueContactOptInWritebackParams } from "./contactOptInWritebackQueue";
import { normalizePhoneToE164 } from "./deliveryConfirmationSmsReplies";

type Client = PrismaClient;
type Tx = Prisma.TransactionClient;
type Signal = { phone: string; optedIn: boolean; source: "twilio_start" | "twilio_stop" | "twilio_21610" | "twilio_invalid_number";
  eventKey: string; occurredAt?: Date; now?: Date };
const key = (value: string) => createHash("sha256").update(value).digest("hex");
const consentPhone = (value: string | null) => {
  const normalized = normalizePhoneToE164(value);
  if (normalized && /^\+[1-9]\d{6,14}$/.test(normalized)) return normalized;
  const digits = value?.replace(/\D/g, "");
  return digits && digits.length <= 15 ? digits : null;
};
const matches = (contact: { phone1: string | null; phone2: string | null }, phone: string | null) =>
  Boolean(phone) && [contact.phone1, contact.phone2].some(value => consentPhone(value) === phone);

export function supportsSmsConsentSync(client: unknown): client is Client {
  const candidate = client as Partial<Client> | undefined;
  return typeof candidate?.$transaction === "function" && Boolean(candidate.smsConsentEvent && candidate.smsConsentState);
}
async function defaultClient() { return (await import("../prisma")).prisma; }
async function lockPhone(tx: Tx, phone: string) {
  await tx.$queryRaw`SELECT set_config('lock_timeout', '5s', true)`;
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sms-consent:${phone}`}, 0))::text`;
}

async function createCorrection(tx: Tx, params: { eventId: string; phone: string; contactId: string;
  optedIn: boolean; source: string; observation: string; now: Date }) {
  const pending = await tx.contactOptInWritebackAction.findFirst({ where: { contactId: params.contactId,
    smsPhone: params.phone, smsConsentEventId: params.eventId, targetValue: params.optedIn,
    status: { in: ["PENDING", "QUEUED"] } } });
  if (pending) return false;
  const dedupeKey = `sms-consent:${key(`${params.eventId}:${params.contactId}:${params.observation}`)}`;
  const existing = await tx.contactOptInWritebackAction.findUnique({ where: { dedupeKey } });
  if (existing) return false;
  await tx.contactOptInWritebackAction.create({ data: { dedupeKey, contactId: params.contactId, channel: "SMS",
    targetField: "Contact.AttributeCONTEXT", targetValue: params.optedIn, source: params.source,
    reason: params.source === "twilio_invalid_number" ? "invalid_phone_number" :
      params.source === "send_gate_repair" ? "erp_opt_in_conflicts_with_active_sms_suppression" : "customer_sms_consent",
    smsConsentEventId: params.eventId, smsPhone: params.phone, nextAttemptAt: params.now } });
  return true;
}

export function isNewerSmsConsent(incoming: { optedIn: boolean; occurredAt: Date },
  current: { optedIn: boolean; occurredAt: Date } | null) {
  return !current || +incoming.occurredAt > +current.occurredAt ||
    (+incoming.occurredAt === +current.occurredAt && !incoming.optedIn && current.optedIn);
}

export async function recordSmsConsentSignal(params: Signal & { client?: Client }) {
  const client = params.client ?? await defaultClient();
  const phone = consentPhone(params.phone);
  if (!phone || (params.source !== "twilio_invalid_number" && !/^\+[1-9]\d{6,14}$/.test(phone)) ||
      (params.source === "twilio_invalid_number" && params.optedIn) || !params.eventKey || params.eventKey.length > 256) {
    throw new Error("sms_consent_identity_required");
  }
  const now = params.now ?? new Date(), occurredAt = params.occurredAt ?? now;
  const reason = params.source === "twilio_invalid_number" ? "invalid_phone_number" : "customer_sms_consent";
  const suppressionReason = params.source === "twilio_invalid_number" ? "Twilio rejected invalid phone number (21211)" : "Twilio SMS opt-out";
  if (!Number.isFinite(+occurredAt)) throw new Error("sms_consent_invalid_timestamp");
  return client.$transaction(async tx => {
    await lockPhone(tx, phone);
    const duplicate = await tx.smsConsentEvent.findUnique({ where: { eventKey: params.eventKey } });
    if (duplicate) {
      if (duplicate.phone !== phone || duplicate.optedIn !== params.optedIn) throw new Error("sms_consent_event_identity_mismatch");
      return { duplicate: true, accepted: false, contactsMatched: 0, corrections: 0 };
    }
    const event = await tx.smsConsentEvent.create({ data: { eventKey: params.eventKey, phone, optedIn: params.optedIn,
      source: params.source, occurredAt, receivedAt: now } });
    const current = await tx.smsConsentState.findUnique({ where: { phone } });
    if (!isNewerSmsConsent({ optedIn: params.optedIn, occurredAt }, current)) {
      return { duplicate: false, accepted: false, contactsMatched: 0, corrections: 0 };
    }
    await tx.smsConsentState.upsert({ where: { phone }, create: { phone, currentEventId: event.id, optedIn: params.optedIn, occurredAt },
      update: { currentEventId: event.id, optedIn: params.optedIn, occurredAt } });
    const contacts = (await tx.contact.findMany({ where: { OR: [{ phone1: { not: null } }, { phone2: { not: null } }] },
      select: { contactId: true, phone1: true, phone2: true } })).filter(contact => matches(contact, phone));
    const active = await tx.smsOptOut.findMany({ where: { isActive: true } });
    const matching = active.filter(row => consentPhone(row.phone) === phone);
    if (params.optedIn) {
      await tx.smsOptOut.updateMany({ where: { id: { in: matching.map(row => row.id) } },
        data: { isActive: false, optedBackInAt: occurredAt, source: params.source } });
    } else if (!matching.length) {
      await tx.smsOptOut.create({ data: { phone, isActive: true, optedOutAt: occurredAt, source: params.source,
        contactId: contacts.length === 1 ? contacts[0].contactId : null, reason: suppressionReason } });
    } else {
      await tx.smsOptOut.updateMany({ where: { id: { in: matching.map(row => row.id) } },
        data: { optedOutAt: occurredAt, source: params.source, reason: suppressionReason } });
    }
    // One shared number may belong to many contacts; batch writes keep the webhook bounded.
    const eligible = contacts.filter(contact => !params.optedIn || !active.some(row =>
      consentPhone(row.phone) !== phone && matches(contact, consentPhone(row.phone))));
    await tx.contact.updateMany({ where: { contactId: { in: eligible.map(contact => contact.contactId) } }, data: { smsOptIn: params.optedIn } });
    const corrections = await tx.contactOptInWritebackAction.createMany({ data: eligible.map(contact => ({
      dedupeKey: `sms-consent:${key(`${event.id}:${contact.contactId}:${event.id}`)}`, contactId: contact.contactId,
      channel: "SMS", targetField: "Contact.AttributeCONTEXT", targetValue: params.optedIn, source: params.source,
      reason, smsConsentEventId: event.id, smsPhone: phone, nextAttemptAt: now,
    })), skipDuplicates: true });
    return { duplicate: false, accepted: true, contactsMatched: contacts.length, corrections: corrections.count };
  }, { maxWait: 5000, timeout: 10000 });
}

export async function recordTwilioSmsOptOutFailure(params: { client?: Client; phone: string; providerCode?: string | null;
  eventKey: string; occurredAt?: Date; now?: Date }) {
  if (!["21610", "21211"].includes(String(params.providerCode))) return { ignored: true };
  return recordSmsConsentSignal({ ...params, optedIn: false,
    source: String(params.providerCode) === "21211" ? "twilio_invalid_number" : "twilio_21610" });
}

// Called only when ordinary fresh import/evaluation observes an ERP opt-in conflicting with local suppression.
export async function observeSmsOptOutMismatch(params: { client: Client; phone: string; contactIds: string[]; now?: Date }) {
  const phone = consentPhone(params.phone), now = params.now ?? new Date();
  if (!phone) throw new Error("sms_consent_identity_required");
  return params.client.$transaction(async tx => {
    await lockPhone(tx, phone);
    let state = await tx.smsConsentState.findUnique({ where: { phone } });
    if (state?.optedIn) return 0;
    if (!state) {
      const suppression = (await tx.smsOptOut.findMany({ where: { isActive: true } }))
        .find(row => consentPhone(row.phone) === phone);
      if (!suppression) return 0;
      const event = await tx.smsConsentEvent.upsert({ where: { eventKey: `known-suppression:${suppression.id}` }, update: {},
        create: { eventKey: `known-suppression:${suppression.id}`, phone, optedIn: false,
          source: "known_local_suppression", occurredAt: suppression.optedOutAt } });
      state = await tx.smsConsentState.create({ data: { phone, currentEventId: event.id, optedIn: false, occurredAt: event.occurredAt } });
    }
    let corrections = 0;
    const sourceEvent = await tx.smsConsentEvent.findUnique({ where: { id: state.currentEventId } });
    const contacts = await tx.contact.findMany({ where: { contactId: { in: params.contactIds } } });
    for (const contact of contacts) {
      if (!matches(contact, phone)) continue;
      if (await createCorrection(tx, { eventId: state.currentEventId, phone, contactId: contact.contactId,
        optedIn: false, source: sourceEvent?.source === "twilio_invalid_number" ? "twilio_invalid_number" : "send_gate_repair",
        observation: (contact.lastSyncedAt ?? contact.updatedAt).toISOString(), now })) corrections++;
    }
    return corrections;
  }, { maxWait: 5000, timeout: 10000 });
}

export async function observeImportedSmsConsent(client: Client, contactIds: string[]) {
  const contacts = await client.contact.findMany({ where: { contactId: { in: contactIds }, smsOptIn: true } });
  if (!contacts.length) return;
  const active = await client.smsOptOut.findMany({ where: { isActive: true }, select: { phone: true } });
  for (const phone of new Set(active.map(row => consentPhone(row.phone)).filter((value): value is string => Boolean(value)))) {
    const ids = contacts.filter(contact => matches(contact, phone)).map(contact => contact.contactId);
    if (!ids.length) continue;
    await observeSmsOptOutMismatch({ client, phone, contactIds: ids });
    await client.contact.updateMany({ where: { contactId: { in: ids } }, data: { smsOptIn: false } });
  }
}

type Job = { status?: string; result?: Record<string, unknown>; error?: string };
async function lookupQueueJob(jobId: string): Promise<Job> {
  const base = process.env.MLD_QUEUE_BASE_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MLD_QUEUE_TOKEN?.trim();
  if (!base || !token) throw new Error("sms_consent_queue_config_missing");
  const response = await fetch(`${/^https?:/.test(base) ? base : `https://${base}`}/api/erp/jobs/${encodeURIComponent(jobId)}`,
    { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`sms_consent_queue_lookup_http_${response.status}`);
  return response.json();
}

export function smsConsentJobOutcome(job: Job, expected = false): "pending" | "written" | "superseded" | "retry" | "failed" {
  if (job.status === "failed") return "retry";
  if (job.status === "resolved") return "failed";
  if (job.status !== "succeeded") return "pending";
  const result = job.result ?? {};
  if (result.status === "superseded") return "superseded";
  if (result.dryRun === true) return "failed";
  if (["written", "already_false", "already_current"].includes(String(result.status))) {
    const verification = result.verification as { verified?: boolean; after?: Record<string, { exposed?: boolean; value?: boolean }> } | undefined;
    const sms = verification?.after?.["Contact.AttributeCONTEXT"];
    return verification?.verified !== false && sms?.exposed === true && sms.value === expected ? "written" : "failed";
  }
  return result.reason === "acumatica_error" || result.reason === "verification_failed" ? "retry" : "failed";
}

export async function reconcileSmsConsentWritebacks(options: { client?: Client; now?: Date; contactIds?: string[];
  enqueue?: (payload: EnqueueContactOptInWritebackParams) => Promise<{ jobId: string }>;
  lookup?: (jobId: string) => Promise<Job> } = {}) {
  const client = options.client ?? await defaultClient(), now = options.now ?? new Date();
  const rows = await client.contactOptInWritebackAction.findMany({ where: { smsConsentEventId: { not: null },
    ...(options.contactIds ? { contactId: { in: options.contactIds } } : {}), status: { in: ["PENDING", "QUEUED"] },
    nextAttemptAt: { lte: now }, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
    orderBy: { nextAttemptAt: "asc" }, take: 25 });
  const summary = { checked: rows.length, queued: 0, written: 0, failed: 0, superseded: 0, dryRun: 0 };
  for (const row of rows) {
    const lease = await client.contactOptInWritebackAction.updateMany({ where: { id: row.id, updatedAt: row.updatedAt,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] }, data: { leaseExpiresAt: new Date(+now + 30000) } });
    if (!lease.count) continue;
    const finish = (data: Prisma.ContactOptInWritebackActionUpdateInput) => client.contactOptInWritebackAction.update({
      where: { id: row.id }, data: { leaseExpiresAt: null, ...data } });
    try {
      const state = await client.smsConsentState.findUnique({ where: { phone: row.smsPhone! } });
      if (!state || state.currentEventId !== row.smsConsentEventId || state.optedIn !== row.targetValue) {
        await finish({ status: "REFUSED", errorMessage: "superseded_by_newer_sms_consent", completedAt: now });
        summary.superseded++; continue;
      }
      if (row.queueJobId) {
        const job = await (options.lookup ?? lookupQueueJob)(row.queueJobId);
        if (job.status === "succeeded" && job.result?.status === "dry_run") {
          await finish({ status: "DRY_RUN", resultSummary: job.result as Prisma.InputJsonObject,
            completedAt: now, errorMessage: null }); summary.dryRun++; continue;
        }
        const outcome = smsConsentJobOutcome(job, row.targetValue);
        if (outcome === "pending") { await finish({ nextAttemptAt: new Date(+now + 60000) }); continue; }
        if (outcome === "written") {
          await finish({ status: "WRITTEN", resultSummary: job.result as Prisma.InputJsonObject, errorMessage: null, completedAt: now });
          summary.written++; continue;
        }
        if (outcome === "superseded") {
          await finish({ status: "REFUSED", resultSummary: job.result as Prisma.InputJsonObject,
            errorMessage: "superseded_by_newer_sms_consent", completedAt: now }); summary.superseded++; continue;
        }
        if (outcome === "failed" || row.attempts >= 5) {
          await finish({ status: "FAILED", resultSummary: job.result as Prisma.InputJsonObject | undefined,
            errorMessage: job.error ?? String(job.result?.reason ?? outcome), completedAt: now }); summary.failed++; continue;
        }
        await finish({ status: "PENDING", queueJobId: null, enqueueGeneration: { increment: 1 }, nextAttemptAt: new Date(+now + 60000 * 2 ** row.attempts),
          errorMessage: job.error ?? String(job.result?.reason ?? "queue_failed") }); continue;
      }
      if (row.attempts >= 5) { await finish({ status: "FAILED", errorMessage: "sms_consent_retry_limit", completedAt: now }); summary.failed++; continue; }
      const event = await client.smsConsentEvent.findUniqueOrThrow({ where: { id: row.smsConsentEventId! } });
      // Stable action identity makes a timeout/retry reuse the same queue operation.
      const queued = await (options.enqueue ?? enqueueContactOptInWriteback)({ contactId: row.contactId, smsOptIn: row.targetValue,
        source: row.source, reason: row.reason,
        smsConsent: { eventId: event.id, actionId: `${row.id}:${row.enqueueGeneration}`, phone: event.phone, occurredAt: event.occurredAt.toISOString() } });
      await finish({ status: "QUEUED", queueJobId: queued.jobId, queuedAt: now, attempts: { increment: 1 },
        nextAttemptAt: new Date(+now + 60000), errorMessage: null }); summary.queued++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const permanent = /status=(400|401|403|409|422)\b/.test(message);
      // Status lookup failures never enqueue a second potentially executing write.
      await finish({ nextAttemptAt: new Date(+now + 60000), errorMessage: message.slice(0, 2048),
        ...(row.queueJobId ? {} : { attempts: { increment: 1 },
          status: permanent || row.attempts >= 4 ? "FAILED" : "PENDING", completedAt: permanent || row.attempts >= 4 ? now : null }) });
      summary.failed++;
    }
  }
  return summary;
}
