import { DeliveryNotificationProviderError } from "./deliveryNotificationProviders";

// A transport exception is not proof that the provider rejected the message.
export function classifyProviderFailure(error: unknown): {
  kind: "PRE_TRANSMISSION" | "REJECTED" | "UNKNOWN";
  retryability: "TRANSIENT" | "PERMANENT" | "UNKNOWN";
} {
  if (!(error instanceof DeliveryNotificationProviderError)) return { kind: "UNKNOWN", retryability: "UNKNOWN" };
  if (error.failureEvidence?.transmission === "NOT_STARTED")
    return { kind: "PRE_TRANSMISSION", retryability: error.failureEvidence.retryability };
  // Compatibility with explicit before-send codes from existing provider adapters.
  if (["TOKEN_REQUEST_FAILED", "TOKEN_MISSING", "INTERNAL_CONFIGURATION_MISSING", "INTERNAL_TOKEN_FAILED_BEFORE_SEND"].includes(error.providerCode ?? ""))
    return { kind: "PRE_TRANSMISSION", retryability: "UNKNOWN" };
  if (error.deliveryFailed || (error.httpStatus !== null && error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408))
    return { kind: "REJECTED", retryability: error.httpStatus === 429 ? "TRANSIENT" : "PERMANENT" };
  return { kind: "UNKNOWN", retryability: "UNKNOWN" };
}

export function isDefiniteProviderRejection(error: unknown): boolean {
  const classification = classifyProviderFailure(error);
  return classification.kind !== "UNKNOWN";
}
