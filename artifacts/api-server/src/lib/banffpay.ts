import { logger } from "./logger";

export interface BanffPayCredentials {
  baseUrl: string;
  clientId: string;
  walletId: string;
  banffId: string;
  banffSecret: string;
}

export interface BanffPayChargeRequest {
  merchantTransactionID: string;
  requestOrigin: string;
  msisdn: string;
  countryCode: string;
  currencyCode: string;
  paymentCode: string;
  paymentProvider?: string;
  amount: string;
  requestType: "Async";
  description: string;
  extraData?: Record<string, string>;
}

export interface BanffPayChargeResponse {
  responseStatus?: {
    responseStatusCode?: number;
    responseStatusDescription?: string;
  };
  results?: Array<{
    statusCode?: string;
    statusDescription?: string;
    merchantTransactionID?: string;
    paymentRequestUUID?: string;
    remarks?: string;
    extraData?: Record<string, unknown>;
  }>;
}

export interface BanffPayTransactionStatus {
  statusCode?: string;
  statusDescription?: string;
  paymentReference?: string;
  merchantTransactionId?: string;
  transactionDate?: string;
  amount?: string | number;
  currencyCode?: string;
  countryCode?: string;
  paymentCode?: string;
  remarks?: string;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number;
  pending?: Promise<string>;
}

export class BanffPayError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "BanffPayError";
  }
}

const tokenCache = new Map<string, CachedToken>();
const REQUEST_TIMEOUT_MS = 15_000;

function safeBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BanffPayError("BanffPay base URL is invalid");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new BanffPayError("BanffPay requires a credential-free HTTPS base URL");
  }
  return parsed.href.replace(/\/+$/, "");
}

export class BanffPayClient {
  private readonly baseUrl: string;
  private readonly cacheKey: string;

  constructor(private readonly credentials: BanffPayCredentials) {
    this.baseUrl = safeBaseUrl(credentials.baseUrl);
    this.cacheKey = `${this.baseUrl}:${credentials.clientId}:${credentials.banffId}`;
  }

  async checkCredentials(): Promise<void> {
    await this.authenticate();
  }

  private async authenticate(force = false): Promise<string> {
    const cached = tokenCache.get(this.cacheKey);
    if (cached?.pending) return cached.pending;
    if (!force && cached && cached.expiresAt > Date.now() + 5_000) return cached.accessToken;

    const entry: CachedToken = cached ?? { accessToken: "", expiresAt: 0 };
    const pending = (async () => {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/auth/login`, {
          method: "POST",
          headers: {
            "X-ClientId": this.credentials.clientId,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            banff_id: this.credentials.banffId,
            banff_secret: this.credentials.banffSecret,
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new BanffPayError(
          error instanceof Error && error.name === "TimeoutError"
            ? "BanffPay authentication timed out"
            : "BanffPay authentication request failed",
        );
      }
      if (!response.ok) {
        throw new BanffPayError(`BanffPay authentication failed (HTTP ${response.status})`, response.status);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new BanffPayError("BanffPay authentication returned invalid JSON");
      }
      const accessToken = (body as { access_token?: unknown } | null)?.access_token;
      if (typeof accessToken !== "string" || !accessToken.trim()) {
        throw new BanffPayError("BanffPay authentication response did not contain an access token");
      }

      const rawExpiry = (body as { expires_in?: unknown }).expires_in;
      const expiryValue = typeof rawExpiry === "number" && Number.isFinite(rawExpiry) && rawExpiry > 0
        ? rawExpiry
        : 240_000;
      /* The Postman example returns 300000; accept either OAuth seconds or milliseconds,
         then cap cache life conservatively so token-unit ambiguity cannot cause expiry races. */
      const expiryMs = Math.min(expiryValue > 10_000 ? expiryValue : expiryValue * 1_000, 240_000);
      entry.accessToken = accessToken;
      entry.expiresAt = Date.now() + Math.max(1_000, expiryMs - 10_000);
      entry.pending = undefined;
      tokenCache.set(this.cacheKey, entry);
      return accessToken;
    })();
    entry.pending = pending;
    tokenCache.set(this.cacheKey, entry);
    try {
      return await pending;
    } catch (error) {
      entry.pending = undefined;
      tokenCache.set(this.cacheKey, entry);
      logger.warn({ statusCode: error instanceof BanffPayError ? error.statusCode : undefined }, "[BanffPay] Authentication failed");
      throw error;
    }
  }

  private async request<T>(
    path: string,
    init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {},
    retryUnauthorized = false,
    includeWalletId = false,
  ): Promise<T> {
    const token = await this.authenticate();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          "X-ClientId": this.credentials.clientId,
          ...(includeWalletId ? { "Banff-wallet-id": this.credentials.walletId } : {}),
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...init.headers,
        },
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new BanffPayError(
        error instanceof Error && error.name === "TimeoutError"
          ? "BanffPay request timed out"
          : "BanffPay request failed",
      );
    }

    if (response.status === 401 && retryUnauthorized) {
      const current = tokenCache.get(this.cacheKey);
      if (current) current.expiresAt = 0;
      await this.authenticate(true);
      return this.request<T>(path, init, false, includeWalletId);
    }
    if (!response.ok) {
      throw new BanffPayError(`BanffPay request failed (HTTP ${response.status})`, response.status);
    }
    try {
      return await response.json() as T;
    } catch {
      throw new BanffPayError("BanffPay returned invalid JSON");
    }
  }

  initiateCharge(body: BanffPayChargeRequest): Promise<BanffPayChargeResponse> {
    return this.request("/api/manager/v1/charge", {
      method: "POST",
      body: JSON.stringify(body),
    }, false, true);
  }

  getTransactionStatus(merchantTransactionId: string): Promise<BanffPayTransactionStatus> {
    return this.request(
      `/v1/api/report/transactionId/${encodeURIComponent(merchantTransactionId)}`,
      { method: "GET" },
      true,
    );
  }
}
