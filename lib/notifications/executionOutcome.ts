
export type ExecutionBoundary = "NOTIFICATION_SUBMISSION" | "NO_RESPONSE_SUBMISSION" | "THANK_YOU_SUBMISSION";
export type BusinessOutcome = "SUCCEEDED" | "PARTIAL" | "FAILED" | "PENDING" | "UNKNOWN";
export type ExecutionOutcome = {
  version: 1;
  boundary: ExecutionBoundary;
  executionStatus: "COMPLETED" | "RUNNING" | "TERMINATED" | "UNKNOWN";
  businessOutcome: BusinessOutcome;
  evidenceQuality: "SUFFICIENT" | "PARTIAL" | "INSUFFICIENT";
  noWork: boolean | null;
  counts: {
    candidates: number | null;
    requiredDispatches: number | null;
    attemptRecords: number | null;
    acceptedAttempts: number | null;
    failedAttempts: number | null;
    failedDispatches: number | null;
    unknownDispatches: number | null;
    pendingOperations: number | null;
    skipped: number | null;
    failedRefreshes: number | null;
  };
  downstream: { pendingWritebacks: number | null; queueFailures: number | null; verification: "NOT_EVALUATED" };
  errorClassifications: string[];
  recovery: "EXPLICIT_RETRY_ONLY" | "RECONCILE_BEFORE_RETRY";
};

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const count = (record: RecordValue, key: string): number | null =>
  typeof record[key] === "number" && Number.isSafeInteger(record[key]) && Number(record[key]) >= 0 ? Number(record[key]) : null;
const first = (...values: Array<number | null>) => values.find(value => value !== null) ?? null;
const add = (left: number | null, right: number | null) => left === null || right === null ? null : left + right;

export function outcomeSucceeded(outcome: ExecutionOutcome) {
  return outcome.executionStatus === "COMPLETED" && outcome.businessOutcome === "SUCCEEDED";
}

// Counts retain their original grains: attempts are not orders or provider HTTP calls.
export function classifyExecutionResult(value: unknown, boundary: ExecutionBoundary): ExecutionOutcome {
  const result = object(value);
  const production = object(result.productionRunReport);
  const summary = object(result.summary);
  const imports = object(result.importSummary);
  const internal = object(result.internalDispatch ?? object(result.internalEscalationReviewPath).dispatch);
  const rawReports = Array.isArray(result.reports) ? rows(result.reports)
    : Array.isArray(result.dispatchReports) ? rows(result.dispatchReports) : null;
  const dispatchReports = rawReports?.filter(row => row.outcome !== "writeback_queue_failed") ?? null;
  const internalReports = Array.isArray(internal.reports) ? rows(internal.reports) : [];
  const thankYou = boundary === "THANK_YOU_SUBMISSION";
  const thankYouSent = count(result, "sent");
  const accepted = first(count(result, "providerAcceptedCount"), count(production, "providerAcceptedCount"),
    thankYou && thankYouSent !== null ? thankYouSent + (dispatchReports?.filter(row => row.outcome === "reconciliation_required" && row.providerAccepted === true).length ?? 0) : null,
    dispatchReports ? dispatchReports.filter(row => row.outcome === "submitted" || row.providerAccepted === true).length : null,
    count(result, "submitted"));
  const failedAttempts = first(count(result, "providerFailedCount"), count(production, "providerFailedCount"));
  const failedDispatches = dispatchReports ? dispatchReports.filter(row => ["failed", "failed_closed"].includes(String(row.outcome))).length : null;
  const unknownDispatches = dispatchReports ? dispatchReports.filter(row =>
    ["reconciliation_required", "already_claimed"].includes(String(row.outcome)) ||
    (row.outcome === "skipped" && (row.reason === "attempt_already_in_flight_or_completed" ||
      String(row.reason).startsWith("event_already_claimed_in_flight_") || row.reason === "event_claimed_without_attempt_explicit_retry_required"))).length : null;
  const internalFailed = internalReports.filter(row => row.outcome === "failed" || row.outcome === "skipped").length;
  const internalUnknown = Math.max(count(internal, "reconciliationRequiredCount") ?? 0,
    internalReports.filter(row => ["reconciliation_required", "not_claimed"].includes(String(row.outcome))).length);
  const failedRefreshes = first(count(imports, "failedOrders"), count(summary, "currentStateRefreshesFailed"),
    Array.isArray(imports.errors) ? rows(imports.errors).length : null);
  const unknown = first(count(result, "reconciliationRequiredCount"), count(production, "reconciliationRequiredCount"), unknownDispatches);
  const failures = first(thankYou ? count(result, "failed") : null, failedDispatches, failedAttempts);
  const acceptedTotal = Object.keys(internal).length ? add(accepted, count(internal, "providerAcceptedCount")) : accepted;
  const errors: string[] = [];
  const numericFields = ["candidateCount", "productionQualifiedCount", "providerAcceptedCount", "providerFailedCount",
    "reconciliationRequiredCount", "pendingCount", "attemptsCreated", "writebacksQueued", "fetched", "failed", "sent", "discoveryErrors"];
  const reportOutcomes = ["submitted", "failed", "failed_closed", "skipped", "previewed", "reconciliation_required", "already_claimed", "writeback_queue_failed"];
  const malformed = (Object.prototype.hasOwnProperty.call(result, "ok") && typeof result.ok !== "boolean") ||
    numericFields.some(key => result[key] !== undefined && result[key] !== null && count(result, key) === null) ||
    (rawReports !== null && rawReports.some(row => !reportOutcomes.includes(String(row.outcome))));
  const supported = typeof result.ok === "boolean" || (thankYou && count(result, "fetched") !== null && count(result, "failed") !== null);
  if (!supported || malformed) errors.push("missing_or_malformed_result");
  if ((failedRefreshes ?? 0) > 0 || object(result.freshImport).globalFailed === true ||
      object(result.freshImport).perOrderFailed === true || rows(result.failedImportExclusions).length > 0 ||
      rows(imports.errors).length > 0) errors.push("fresh_import_failed");
  if ((count(result, "discoveryErrors") ?? 0) > 0) errors.push("discovery_rows_unreadable");
  if ((failures ?? 0) > 0 || (failedDispatches ?? 0) > 0 || internalFailed > 0 || internal.ok === false ||
      ((failedAttempts ?? 0) > 0 && (accepted ?? 0) === 0)) errors.push("required_operation_failed");
  if (result.ok === false && !errors.length) errors.push("unsuccessful_result");
  const pending = count(result, "pendingCount");
  const writebacks = dispatchReports?.flatMap(row => rows(row.writebacks));
  const queuedWrites = writebacks?.filter(row => ["queued", "pending", "processing"].includes(String(object(row.evaluation).acumaticaWritebackStatus).toLowerCase())).length ?? null;
  const failedWrites = writebacks?.filter(row => row.error || ["failed", "enqueue_failed", "refused"].includes(String(object(row.evaluation).acumaticaWritebackStatus).toLowerCase())).length ?? null;
  if ((unknown ?? 0) > 0 || (unknownDispatches ?? 0) > 0 || internalUnknown > 0) errors.push("outcome_unknown");
  let businessOutcome: BusinessOutcome;
  if (!supported || malformed || errors.includes("outcome_unknown")) businessOutcome = "UNKNOWN";
  else if (errors.length) businessOutcome = (acceptedTotal ?? accepted ?? count(internal, "providerAcceptedCount") ?? 0) > 0 ? "PARTIAL" : "FAILED";
  else if ((pending ?? 0) > 0) businessOutcome = "PENDING";
  else businessOutcome = "SUCCEEDED";
  const candidates = first(count(result, "candidateCount"), thankYou ? count(result, "scoped") : null);
  const required = dispatchReports ? dispatchReports.length + internalReports.length : first(count(result, "productionQualifiedCount"), thankYou ? count(result, "eligible") : null);
  const noWork = businessOutcome === "SUCCEEDED"
    ? (required !== null ? required === 0 : candidates !== null ? candidates === 0 : null) : false;
  return {
    version: 1, boundary, executionStatus: supported && !malformed ? "COMPLETED" : "UNKNOWN", businessOutcome,
    evidenceQuality: !supported || malformed ? "INSUFFICIENT" : required === null ? "PARTIAL" : "SUFFICIENT",
    noWork,
    counts: { candidates, requiredDispatches: required,
      attemptRecords: first(count(result, "attemptsCreated"),
        add(count(result, "notificationAttemptsCreated"), count(result, "notificationGroupAttemptsCreated"))),
      acceptedAttempts: acceptedTotal ?? accepted, failedAttempts,
      failedDispatches: failedDispatches === null ? failures : failedDispatches + internalFailed,
      unknownDispatches: unknown === null && unknownDispatches === null && !internalUnknown ? null : Math.max(unknown ?? 0, unknownDispatches ?? 0) + internalUnknown,
      pendingOperations: pending,
      skipped: first(count(result, "skipped"), count(result, "dedupeSkippedCount")), failedRefreshes },
    downstream: { pendingWritebacks: first(count(result, "writebacksQueued"), writebacks?.length ? queuedWrites : null),
      queueFailures: first(count(result, "writebackQueueFailures"), writebacks?.length ? failedWrites : null), verification: "NOT_EVALUATED" },
    errorClassifications: errors,
    recovery: businessOutcome === "UNKNOWN" || businessOutcome === "PENDING" ? "RECONCILE_BEFORE_RETRY" : "EXPLICIT_RETRY_ONLY",
  };
}

export function withExecutionOutcome<T extends object>(result: T, boundary: ExecutionBoundary) {
  const executionOutcome = classifyExecutionResult(result, boundary);
  return { ...result, ok: outcomeSucceeded(executionOutcome), executionOutcome };
}

// Only use versioned evidence, never infer an outcome for historical scheduler rows.
export function readExecutionOutcome(value: unknown): ExecutionOutcome | null {
  const outcome = object(object(value).executionOutcome);
  const counts = object(outcome.counts);
  const downstream = object(outcome.downstream);
  const validCount = (value: unknown) => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  if (outcome.version !== 1 || !["NOTIFICATION_SUBMISSION", "NO_RESPONSE_SUBMISSION", "THANK_YOU_SUBMISSION"].includes(String(outcome.boundary)) ||
      !["COMPLETED", "RUNNING", "TERMINATED", "UNKNOWN"].includes(String(outcome.executionStatus)) ||
      !["SUCCEEDED", "PARTIAL", "FAILED", "PENDING", "UNKNOWN"].includes(String(outcome.businessOutcome)) ||
      !["SUFFICIENT", "PARTIAL", "INSUFFICIENT"].includes(String(outcome.evidenceQuality)) ||
      !Array.isArray(outcome.errorClassifications) || outcome.errorClassifications.some(value => typeof value !== "string") ||
      !["EXPLICIT_RETRY_ONLY", "RECONCILE_BEFORE_RETRY"].includes(String(outcome.recovery)) ||
      (outcome.noWork !== null && typeof outcome.noWork !== "boolean") ||
      !["candidates", "requiredDispatches", "attemptRecords", "acceptedAttempts", "failedAttempts", "failedDispatches",
        "unknownDispatches", "pendingOperations", "skipped", "failedRefreshes"].every(key => validCount(counts[key])) ||
      !validCount(downstream.pendingWritebacks) || !validCount(downstream.queueFailures) || downstream.verification !== "NOT_EVALUATED") return null;
  return outcome as ExecutionOutcome;
}

export function executionResultOutcome(value: unknown, boundary: ExecutionBoundary) {
  const classified = classifyExecutionResult(value, boundary);
  const recorded = readExecutionOutcome(value);
  // A recorded successful outcome cannot override contradictory failure evidence.
  return recorded && recorded.boundary === boundary && recorded.businessOutcome !== "SUCCEEDED" ? recorded : classified;
}

export class ExecutionResultError extends Error {
  readonly executionOutcome: ExecutionOutcome;
  constructor(message: string, readonly partialResult: RecordValue, boundary: ExecutionBoundary, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExecutionResultError";
    const outcome = classifyExecutionResult({ ...partialResult, ok: false }, boundary);
    this.executionOutcome = { ...outcome, executionStatus: "TERMINATED",
      errorClassifications: [...new Set([...outcome.errorClassifications, "execution_exception"])],
      evidenceQuality: "PARTIAL" };
  }
}

export function failedExecutionResult(error: unknown, boundary: ExecutionBoundary) {
  const failure = error instanceof ExecutionResultError ? error
    : new ExecutionResultError(error instanceof Error ? error.message : String(error), {}, boundary);
  const context = error instanceof Error ? (error as Error & { executionContext?: unknown; executionProviderFacts?: unknown }) : null;
  return { ...failure.partialResult, ok: false, executionOutcome: failure.executionOutcome,
    ...(context?.executionContext ? { executionContext: context.executionContext, executionProviderFacts: context.executionProviderFacts } : {}) };
}

export function persistedExecutionResult(value: unknown, outcome: ExecutionOutcome) {
  return { ...object(value), executionOutcome: outcome };
}

export async function trackExecution<T extends object>(boundary: ExecutionBoundary,
  task: (record: (evidence: RecordValue) => void) => Promise<T>) {
  let partial: RecordValue = {};
  try {
    return withExecutionOutcome(await task(evidence => { partial = { ...partial, ...evidence }; }), boundary);
  } catch (error) {
    if (error instanceof ExecutionResultError) {
      const previous = Array.isArray(partial.reports) ? rows(partial.reports) : rows(partial.dispatchReports);
      const later = error.partialResult;
      if (previous.length && Array.isArray(later.reports)) {
        partial = { ...partial, ...later, reports: [...previous, ...rows(later.reports)],
          providerAcceptedCount: add(count(partial, "providerAcceptedCount"), count(later, "providerAcceptedCount")) };
      } else partial = { ...partial, ...later };
    }
    throw new ExecutionResultError(error instanceof Error ? error.message : String(error), partial, boundary);
  }
}
