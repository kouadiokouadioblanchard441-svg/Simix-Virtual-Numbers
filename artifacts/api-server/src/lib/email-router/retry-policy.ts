import { ProviderSendError, retryDelayMs, type EmailPayload } from "./types";

export const QUOTA_RETRY_DELAY_MS = 15 * 60_000;

export function isQuotaOrRateLimitError(error: unknown): boolean {
  const structured = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  } | null;

  if (
    error instanceof ProviderSendError && error.status === 429 ||
    structured?.status === 429 ||
    structured?.statusCode === 429 ||
    structured?.response?.status === 429
  ) {
    return true;
  }

  const code = String(structured?.code ?? (error instanceof ProviderSendError ? error.code : "")).toLowerCase();
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return [
    "429",
    "quota",
    "rate limit",
    "rate-limit",
    "too many request",
    "daily limit",
    "monthly limit",
    "sending limit",
    "limit exceeded",
    "exceeded your",
    "insufficient credit",
    "insufficient balance",
    "throttl",
  ].some(marker => message.includes(marker) || code.includes(marker));
}

export function canWaitIndefinitelyForQuota(payload: EmailPayload): boolean {
  const type = payload.metadata?.["type"];
  return type !== "otp" && type !== "password_reset";
}

export function getEmailRetryDecision(input: {
  payload: EmailPayload;
  quotaOrRateLimitDetected: boolean;
  definitiveFailureDetected: boolean;
  attempts: number;
}): { retryable: boolean; remainsPending: boolean; delayMs: number } {
  const retryable = input.quotaOrRateLimitDetected && canWaitIndefinitelyForQuota(input.payload);
  return {
    retryable,
    remainsPending: !input.definitiveFailureDetected && (retryable || input.attempts < 5),
    delayMs: input.quotaOrRateLimitDetected
      ? QUOTA_RETRY_DELAY_MS
      : retryDelayMs(input.attempts),
  };
}
