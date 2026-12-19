const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const MAX_TOKEN_LENGTH = 2_048;

export type TurnstileFailure = "not_configured" | "unavailable" | "rejected";

export interface TurnstileResult {
  success: boolean;
  errorCodes: string[];
  failure?: TurnstileFailure;
}

type SiteverifyResponse = {
  success?: unknown;
  hostname?: unknown;
  action?: unknown;
  "error-codes"?: unknown;
};

export function getAllowedTurnstileHostnames(): string[] {
  const configured = process.env.TURNSTILE_ALLOWED_HOSTNAMES
    ?.split(",")
    .map(host => host.trim().toLowerCase())
    .filter(Boolean);
  if (configured?.length) return [...new Set(configured)];

  const hostnames = new Set(["simix.site", "www.simix.site"]);
  if (process.env.NODE_ENV !== "production") {
    if (process.env.REPLIT_DEV_DOMAIN) {
      hostnames.add(process.env.REPLIT_DEV_DOMAIN.trim().toLowerCase());
    }
    for (const domain of (process.env.REPLIT_DOMAINS ?? "").split(",")) {
      if (domain.trim()) hostnames.add(domain.trim().toLowerCase());
    }
    hostnames.add("localhost");
    hostnames.add("127.0.0.1");
  }
  return [...hostnames];
}

export function validateTurnstileSiteverifyResponse(
  response: SiteverifyResponse,
  expectedAction: string,
  allowedHostnames: string[],
): TurnstileResult {
  const errorCodes = Array.isArray(response["error-codes"])
    ? response["error-codes"].filter((code): code is string => typeof code === "string")
    : [];

  if (response.success !== true) {
    if (errorCodes.some(code => code === "missing-input-secret" || code === "invalid-input-secret")) {
      return { success: false, errorCodes, failure: "not_configured" };
    }
    if (errorCodes.some(code => code === "bad-request" || code === "internal-error")) {
      return { success: false, errorCodes, failure: "unavailable" };
    }
    return { success: false, errorCodes, failure: "rejected" };
  }

  const hostname = typeof response.hostname === "string"
    ? response.hostname.toLowerCase()
    : "";
  const allowed = new Set(allowedHostnames.map(host => host.trim().toLowerCase()));
  if (!hostname || !allowed.has(hostname)) {
    return { success: false, errorCodes: ["hostname-mismatch"], failure: "rejected" };
  }

  if (response.action !== expectedAction) {
    return { success: false, errorCodes: ["action-mismatch"], failure: "rejected" };
  }

  return { success: true, errorCodes: [] };
}

export async function verifyTurnstileToken(
  token: string | undefined,
  remoteip: string | undefined,
  expectedAction: string,
): Promise<TurnstileResult> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();

  if (!secret || !siteKey) {
    return { success: false, errorCodes: ["not-configured"], failure: "not_configured" };
  }
  if (!token || typeof token !== "string" || token.trim().length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { success: false, errorCodes: ["invalid-input-response"], failure: "rejected" };
  }

  try {
    const params = new URLSearchParams({
      secret,
      response: token.trim(),
    });
    if (remoteip) params.set("remoteip", remoteip);

    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) {
      return { success: false, errorCodes: ["siteverify-unavailable"], failure: "unavailable" };
    }

    const payload = await response.json().catch(() => null) as SiteverifyResponse | null;
    if (!payload || typeof payload !== "object") {
      return { success: false, errorCodes: ["invalid-siteverify-response"], failure: "unavailable" };
    }

    return validateTurnstileSiteverifyResponse(
      payload,
      expectedAction,
      getAllowedTurnstileHostnames(),
    );
  } catch {
    return { success: false, errorCodes: ["siteverify-unavailable"], failure: "unavailable" };
  }
}
