type AttemptEvidence = {
  status: string; success?: boolean; externalMessageId?: string | null;
  httpStatus?: number | null; providerCode?: string | null; errorMessage?: string | null;
};

export function thankYouAttemptRequiresReconciliation(attempt: AttemptEvidence) {
  if (attempt.success || attempt.externalMessageId) return true;
  if (attempt.status !== "FAILED") return true;
  if (/^\[provider_failure:(PRE_TRANSMISSION|REJECTED)\]/.test(attempt.errorMessage ?? "")) return false;
  if (["TOKEN_REQUEST_FAILED", "TOKEN_MISSING", "INTERNAL_CONFIGURATION_MISSING", "INTERNAL_TOKEN_FAILED_BEFORE_SEND"].includes(attempt.providerCode ?? "")) return false;
  return !(attempt.httpStatus && attempt.httpStatus >= 400 && attempt.httpStatus < 500 && attempt.httpStatus !== 408);
}

export function thankYouSummaryHealthy(result: Record<string, unknown>) {
  return ["failed", "reconciliationRequiredCount", "discoveryErrors", "writebackQueueFailures"]
    .every(key => typeof result[key] === "number" && Number.isSafeInteger(result[key]) && Number(result[key]) === 0);
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

export function thankYouWritebackVerified(job: { status?: string; result?: unknown }, order: { orderType: string; orderNumber: string }) {
  const result = record(job.result), operation = record(result.result), verification = record(operation.verification);
  return job.status === "succeeded" && result.ok === true && verification.verified === true &&
    verification.source === "ERP_GET" && verification.field === "THANKYOU" && verification.value === true &&
    verification.orderType === order.orderType && verification.orderNumber === order.orderNumber;
}
