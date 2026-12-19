const INTERNAL_ERROR_MESSAGE = "Une erreur interne est survenue.";

type ErrorRecord = Record<string, unknown> & {
  cause?: unknown;
};

export function isDatabaseError(error: unknown): boolean {
  let current = error;
  const seen = new Set<object>();

  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) {
      return false;
    }

    seen.add(current);
    const candidate = current as ErrorRecord;

    if (
      candidate.name === "DrizzleQueryError" ||
      (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/i.test(candidate.code)) ||
      (typeof candidate.query === "string" && Array.isArray(candidate.params))
    ) {
      return true;
    }

    current = candidate.cause;
  }

  return false;
}

export function getSafeErrorMessage(error: unknown): string {
  if (isDatabaseError(error)) {
    return INTERNAL_ERROR_MESSAGE;
  }

  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return INTERNAL_ERROR_MESSAGE;
}

export function getPublicErrorMessage(error: unknown, status: number): string {
  if (!Number.isInteger(status) || status < 400 || status > 599 || status >= 500) {
    return INTERNAL_ERROR_MESSAGE;
  }

  return getSafeErrorMessage(error);
}
