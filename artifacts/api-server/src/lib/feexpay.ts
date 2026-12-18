import { createHmac, timingSafeEqual } from "node:crypto";

export const FEEXPAY_API_BASE_URL = "https://api-v2.feexpay.me";

export type FeexpayTerminalStatus = "completed" | "failed" | "pending";

export interface FeexpayPaymentResponse {
  reference: string;
  status: string;
  message?: string;
  amount?: number | string;
  currency?: string;
  phoneNumber?: string;
  network?: string;
  callback_info?: unknown;
  [key: string]: unknown;
}

export interface FeexpayPayinInput {
  network: string;
  amount: number;
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  description: string;
  callbackInfo: Record<string, string>;
  idempotencyKey: string;
}

export class FeexpayApiError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "FeexpayApiError";
  }
}

export class FeexpayClient {
  constructor(
    private readonly apiKey: string,
    private readonly shopId: string,
    private readonly baseUrl = FEEXPAY_API_BASE_URL,
  ) {}

  async initiatePayin(input: FeexpayPayinInput): Promise<FeexpayPaymentResponse> {
    if (!FEEXPAY_NETWORK_CODES.has(input.network)) {
      throw new FeexpayApiError("Unsupported FeexPay network");
    }
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
      throw new FeexpayApiError("FeexPay amount must be a positive integer");
    }

    const body = {
      shop: this.shopId,
      amount: input.amount,
      phoneNumber: input.phoneNumber.replace(/\D/g, ""),
      ...(input.firstName ? { first_name: input.firstName } : {}),
      ...(input.lastName ? { last_name: input.lastName } : {}),
      ...(input.email ? { email: input.email } : {}),
      description: input.description,
      callback_info: input.callbackInfo,
    };

    return this.request<FeexpayPaymentResponse>(
      `/api/transactions/public/requesttopay/${input.network}`,
      {
        method: "POST",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: JSON.stringify(body),
      },
    );
  }

  async getPaymentStatus(reference: string): Promise<FeexpayPaymentResponse> {
    if (!reference.trim()) throw new FeexpayApiError("FeexPay reference is required");
    return this.request<FeexpayPaymentResponse>(
      `/api/transactions/public/single/status/${encodeURIComponent(reference)}`,
      { method: "GET" },
    );
  }

  async checkCredentials(): Promise<void> {
    await this.request<unknown>(
      `/api/balance/public/getByShop/${encodeURIComponent(this.shopId)}`,
      { method: "GET" },
    );
  }

  private async request<T>(path: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          ...init.headers,
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new FeexpayApiError("Unable to reach FeexPay");
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new FeexpayApiError("FeexPay returned an invalid response", response.status);
    }

    if (!response.ok) {
      const body = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
      const safeCode = typeof body.code === "string" ? body.code : "";
      throw new FeexpayApiError(
        safeCode ? `FeexPay request failed (${safeCode})` : `FeexPay request failed (${response.status})`,
        response.status,
      );
    }
    return payload as T;
  }
}

export const FEEXPAY_NETWORK_CODES = new Set([
  "mtn", "moov", "celtiis_bj",
  "togocom_tg", "moov_tg",
  "mtn_ci", "moov_ci", "wave_ci", "orange_ci", "djamo_ci",
  "mtn_cg",
  "orange_sn", "wave_sn", "free_sn",
  "moov_bf", "orange_bf", "wave_bf",
]);

const COUNTRY_NETWORKS: Record<string, Record<string, string>> = {
  // Coris and B-MO require customer OTP confirmation steps not implemented here.
  BJ: { mtn: "mtn", moov: "moov", celtiis: "celtiis_bj" },
  TG: { togocom: "togocom_tg", tmoney: "togocom_tg", moov: "moov_tg" },
  CI: { mtn: "mtn_ci", moov: "moov_ci", wave: "wave_ci", orange: "orange_ci", djamo: "djamo_ci" },
  CG: { mtn: "mtn_cg" },
  SN: { orange: "orange_sn", wave: "wave_sn", free: "free_sn" },
  BF: { moov: "moov_bf", orange: "orange_bf", wave: "wave_bf" },
};

export function getFeexpayNetworkCode(countryCode: string, operatorSlug: string): string | null {
  const country = countryCode.trim().toUpperCase();
  const operator = operatorSlug.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const byCountry = COUNTRY_NETWORKS[country];
  if (!byCountry) return null;
  const code = byCountry[operator];
  return code && FEEXPAY_NETWORK_CODES.has(code) ? code : null;
}

export function normalizeFeexpayStatus(status: unknown): FeexpayTerminalStatus {
  const value = String(status ?? "").trim().toUpperCase();
  if (value === "SUCCESSFUL") return "completed";
  if (["FAILED", "CANCELLED", "CANCELED", "EXPIRED"].includes(value)) return "failed";
  return "pending";
}

export function verifyFeexpayWebhookSignature(input: {
  rawBody: string | Buffer;
  timestamp: string | undefined;
  deliveryId: string | undefined;
  signature: string | undefined;
  secret: string;
  nowMs?: number;
}): boolean {
  const { rawBody, timestamp, deliveryId, signature, secret } = input;
  if (!timestamp || !deliveryId || !signature || !secret) return false;
  if (!/^\d{10,13}$/.test(timestamp)) return false;

  const parsedTimestamp = Number(timestamp);
  const timestampMs = timestamp.length === 13 ? parsedTimestamp : parsedTimestamp * 1000;
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(timestampMs) || Math.abs(nowMs - timestampMs) > 5 * 60 * 1000) return false;

  const expected = createHmac("sha256", secret)
    .update(timestamp)
    .update(".")
    .update(deliveryId)
    .update(".")
    .update(rawBody)
    .digest();
  const candidates = signature.split(",").map(value => value.trim())
    .filter(value => value.startsWith("v1="))
    .map(value => value.slice(3));

  return candidates.some(candidate => {
    if (!/^[a-f0-9]{64}$/i.test(candidate)) return false;
    const supplied = Buffer.from(candidate, "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}
