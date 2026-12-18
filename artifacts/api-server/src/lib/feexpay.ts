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
  payment_url?: string;
  url?: string;
  bank_name?: string;
  amount_expected?: number | string;
  bank_account?: {
    account_name?: string;
    account_number?: string;
    bank_name?: string;
    bank_code?: string;
    expires_at?: string;
  };
  callback_info?: unknown;
  [key: string]: unknown;
}

export interface FeexpayNigeriaBankTransfer {
  amountExpected: number;
  accountName: string;
  accountNumber: string;
  bankName: string;
  bankCode?: string;
  expiresAt: string;
}

export type FeexpayNigeriaBankTransferResult =
  | { status: "ready"; bankTransfer: FeexpayNigeriaBankTransfer }
  | { status: "amount_mismatch" | "missing_details" | "invalid_expiry" | "expired" };

export function normalizeFeexpayNigeriaBankTransfer(
  response: FeexpayPaymentResponse,
  requestedAmount: number,
  nowMs = Date.now(),
): FeexpayNigeriaBankTransferResult {
  const amountExpected = Number(response.amount_expected ?? requestedAmount);
  if (!Number.isSafeInteger(amountExpected) || amountExpected <= 0 || amountExpected !== requestedAmount) {
    return { status: "amount_mismatch" };
  }

  const account = response.bank_account;
  const accountName = typeof account?.account_name === "string"
    ? account.account_name.replace(/[\r\n]/g, " ").trim().slice(0, 120)
    : "";
  const accountNumber = typeof account?.account_number === "string"
    ? account.account_number.replace(/[\r\n]/g, "").trim().slice(0, 40)
    : "";
  const bankName = typeof account?.bank_name === "string"
    ? account.bank_name.replace(/[\r\n]/g, " ").trim().slice(0, 80)
    : "";
  const expiresAt = typeof account?.expires_at === "string" ? account.expires_at.trim().slice(0, 50) : "";
  if (!accountName || !/^[A-Za-z0-9-]{1,40}$/.test(accountNumber) || !bankName) {
    return { status: "missing_details" };
  }

  const expiresAtMs = Date.parse(expiresAt);
  if (!expiresAt || !Number.isFinite(expiresAtMs)) return { status: "invalid_expiry" };
  if (expiresAtMs <= nowMs) return { status: "expired" };

  const bankCode = typeof account?.bank_code === "string" &&
    /^[A-Za-z0-9_-]{1,32}$/.test(account.bank_code)
    ? account.bank_code
    : undefined;
  return {
    status: "ready",
    bankTransfer: {
      amountExpected,
      accountName,
      accountNumber,
      bankName,
      ...(bankCode ? { bankCode } : {}),
      expiresAt,
    },
  };
}

export function isFeexpayNigeriaBankTransferActive(
  bankTransfer: FeexpayNigeriaBankTransfer,
  nowMs = Date.now(),
): boolean {
  const expiresAtMs = Date.parse(bankTransfer.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export interface FeexpayBank {
  code: string;
  name: string;
}

export interface FeexpayBankListResponse {
  banks: FeexpayBank[];
}

export interface FeexpayPayinInput {
  network: string;
  amount: number;
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  otp?: string;
  motif?: string;
  description: string;
  callbackInfo: Record<string, string>;
  idempotencyKey?: string;
}

export interface FeexpayCardPayinInput {
  amount: number;
  currency: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  city: string;
  zip: string;
  countryCode: string;
  description: string;
  callbackInfo: string;
}

export interface FeexpayPiSpiPayinInput {
  amount: number;
  phoneNumber: number;
  firstName: string;
  lastName: string;
  callbackUrl: string;
  callbackInfo: string;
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
    if (!FEEXPAY_MOBILE_NETWORK_CODES.has(input.network)) {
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
      ...(input.otp ? { otp: input.otp } : {}),
      ...(input.motif ? { motif: input.motif.replace(/[^A-Za-z0-9]/g, "").slice(0, 40) } : {}),
      description: input.description,
      callback_info: input.callbackInfo,
    };

    return this.request<FeexpayPaymentResponse>(
      `/api/transactions/public/requesttopay/${input.network}`,
      {
        method: "POST",
        ...(input.idempotencyKey ? { headers: { "Idempotency-Key": input.idempotencyKey } } : {}),
        body: JSON.stringify(body),
      },
    );
  }

  async listNigeriaPayWithBanks(): Promise<FeexpayBank[]> {
    const response = await this.request<FeexpayBankListResponse>(
      "/api/transactions/public/requesttopay/pay_with_bank_ng/banks",
      { method: "GET" },
    );
    if (!response || !Array.isArray(response.banks)) {
      throw new FeexpayApiError("FeexPay returned an invalid bank list");
    }
    return response.banks.filter((bank): bank is FeexpayBank =>
      !!bank &&
      typeof bank.code === "string" &&
      /^[A-Za-z0-9_-]{1,32}$/.test(bank.code) &&
      typeof bank.name === "string" &&
      !!bank.name.trim(),
    );
  }

  async initiateNigeriaBankTransfer(input: {
    amount: number;
    email?: string;
    description: string;
    callbackInfo: Record<string, string>;
    idempotencyKey?: string;
  }): Promise<FeexpayPaymentResponse> {
    return this.initiateNigeriaBankPayin("bank_transfer_ng", {
      shop: this.shopId,
      amount: input.amount,
      description: input.description,
      ...(input.email ? { email: input.email } : {}),
      callback_info: input.callbackInfo,
    }, input.idempotencyKey);
  }

  async initiateNigeriaPayWithBank(input: {
    amount: number;
    bankCode: string;
    email?: string;
    redirectUrl?: string;
    description: string;
    callbackInfo: Record<string, string>;
    idempotencyKey?: string;
  }): Promise<FeexpayPaymentResponse> {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(input.bankCode)) {
      throw new FeexpayApiError("Invalid FeexPay bank code");
    }
    return this.initiateNigeriaBankPayin("pay_with_bank_ng", {
      shop: this.shopId,
      amount: input.amount,
      bank_code: input.bankCode,
      ...(input.redirectUrl ? { redirect_url: input.redirectUrl } : {}),
      description: input.description,
      ...(input.email ? { email: input.email } : {}),
      callback_info: input.callbackInfo,
    }, input.idempotencyKey);
  }

  async initiateCardPayin(input: FeexpayCardPayinInput): Promise<FeexpayPaymentResponse> {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
      throw new FeexpayApiError("FeexPay amount must be a positive integer");
    }
    if (input.currency.toUpperCase() !== "XOF") {
      throw new FeexpayApiError("Unsupported FeexPay card currency");
    }
    const country = input.countryCode.trim().toUpperCase();
    if (!FEEXPAY_CARD_COUNTRIES.has(country)) {
      throw new FeexpayApiError("Unsupported FeexPay card country");
    }
    return this.request<FeexpayPaymentResponse>(
      "/api/transactions/public/requesttopay/init",
      {
        method: "POST",
        body: JSON.stringify({
          shop: this.shopId,
          amount: String(input.amount),
          currency: input.currency.toUpperCase(),
          first_name: input.firstName.trim(),
          last_name: input.lastName.trim(),
          email: input.email.trim(),
          phoneNumber: input.phoneNumber.replace(/\D/g, ""),
          city: input.city.trim(),
          zip: input.zip.trim(),
          country,
          description: input.description,
          callback_info: input.callbackInfo,
        }),
      },
    );
  }

  async initiatePiSpiPayin(input: FeexpayPiSpiPayinInput): Promise<FeexpayPaymentResponse> {
    if (!Number.isSafeInteger(input.amount) || input.amount < 100) {
      throw new FeexpayApiError("FeexPay PI SPI amount must be at least 100 XOF");
    }
    if (!Number.isSafeInteger(input.phoneNumber) || input.phoneNumber <= 0) {
      throw new FeexpayApiError("FeexPay PI SPI phone number is invalid");
    }
    const callbackUrl = new URL(input.callbackUrl);
    if (callbackUrl.protocol !== "https:" || callbackUrl.username || callbackUrl.password) {
      throw new FeexpayApiError("FeexPay PI SPI callback URL must use HTTPS");
    }
    const response = await this.request<FeexpayPaymentResponse & { data?: FeexpayPaymentResponse; success?: boolean }>(
      "/api/transactions/public/requesttopay/pi_spi",
      {
        method: "POST",
        body: JSON.stringify({
          amount: input.amount,
          shop: this.shopId,
          phoneNumber: input.phoneNumber,
          description: "Simix wallet recharge",
          first_name: input.firstName.trim(),
          last_name: input.lastName.trim(),
          callback_url: callbackUrl.toString(),
          callback_info: input.callbackInfo,
        }),
      },
    );
    if (response.success === false) {
      throw new FeexpayApiError("FeexPay rejected the PI SPI payment request");
    }
    return response.data ?? response;
  }

  private async initiateNigeriaBankPayin(
    network: "bank_transfer_ng" | "pay_with_bank_ng",
    body: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<FeexpayPaymentResponse> {
    if (!Number.isSafeInteger(body.amount) || Number(body.amount) <= 0) {
      throw new FeexpayApiError("FeexPay amount must be a positive integer");
    }
    return this.request<FeexpayPaymentResponse>(
      `/api/transactions/public/requesttopay/${network}`,
      {
        method: "POST",
        ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
        body: JSON.stringify(body),
      },
    );
  }

  async confirmBmo(reference: string, otp: string): Promise<FeexpayPaymentResponse> {
    if (!reference.trim()) throw new FeexpayApiError("FeexPay reference is required");
    if (!/^\d{4,10}$/.test(otp)) throw new FeexpayApiError("B-MO OTP is invalid");
    return this.request<FeexpayPaymentResponse>(
      "/api/transactions/public/requesttopay/bmo/confirm",
      { method: "POST", body: JSON.stringify({ reference, otp }) },
    );
  }

  async cancelBmo(reference: string): Promise<FeexpayPaymentResponse> {
    if (!reference.trim()) throw new FeexpayApiError("FeexPay reference is required");
    return this.request<FeexpayPaymentResponse>(
      "/api/transactions/public/requesttopay/bmo/cancel",
      { method: "POST", body: JSON.stringify({ reference }) },
    );
  }

  async getPaymentStatus(reference: string): Promise<FeexpayPaymentResponse> {
    if (!reference.trim()) throw new FeexpayApiError("FeexPay reference is required");
    const response = await this.request<FeexpayPaymentResponse & { data?: FeexpayPaymentResponse; success?: boolean }>(
      `/api/transactions/public/single/status/${encodeURIComponent(reference)}`,
      { method: "GET" },
    );
    if (response.success === false) {
      throw new FeexpayApiError("FeexPay could not verify the payment status");
    }
    return typeof response.reference === "string" ? response : response.data ?? response;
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

export interface FeexpayMarketChannel {
  countryCode: string;
  countryName: string;
  operatorSlug: string;
  operatorName: string;
  networkCode: string;
  requiresCustomerOtp: boolean;
}

/**
 * Mobile Money direct-Payin channels documented by FeexPay API v2.
 * Coris and B-MO use a post-initiation OTP challenge. Orange Burkina requires
 * the customer to generate an OTP before initiation.
 * Nigeria's bank-transfer options are not Mobile Money channels.
 */
export const FEEXPAY_MARKET_CATALOG: readonly FeexpayMarketChannel[] = [
  { countryCode: "BJ", countryName: "Bénin", operatorSlug: "mtn", operatorName: "MTN", networkCode: "mtn", requiresCustomerOtp: false },
  { countryCode: "BJ", countryName: "Bénin", operatorSlug: "moov", operatorName: "Moov", networkCode: "moov", requiresCustomerOtp: false },
  { countryCode: "BJ", countryName: "Bénin", operatorSlug: "celtiis", operatorName: "Celtiis", networkCode: "celtiis_bj", requiresCustomerOtp: false },
  { countryCode: "BJ", countryName: "Bénin", operatorSlug: "coris", operatorName: "Coris", networkCode: "coris", requiresCustomerOtp: true },
  { countryCode: "BJ", countryName: "Bénin", operatorSlug: "bmo", operatorName: "B-MO", networkCode: "bmo", requiresCustomerOtp: true },
  { countryCode: "BF", countryName: "Burkina Faso", operatorSlug: "moov", operatorName: "Moov", networkCode: "moov_bf", requiresCustomerOtp: false },
  { countryCode: "BF", countryName: "Burkina Faso", operatorSlug: "orange", operatorName: "Orange", networkCode: "orange_bf", requiresCustomerOtp: true },
  { countryCode: "BF", countryName: "Burkina Faso", operatorSlug: "wave", operatorName: "Wave", networkCode: "wave_bf", requiresCustomerOtp: false },
  { countryCode: "CI", countryName: "Côte d’Ivoire", operatorSlug: "mtn", operatorName: "MTN", networkCode: "mtn_ci", requiresCustomerOtp: false },
  { countryCode: "CI", countryName: "Côte d’Ivoire", operatorSlug: "moov", operatorName: "Moov", networkCode: "moov_ci", requiresCustomerOtp: false },
  { countryCode: "CI", countryName: "Côte d’Ivoire", operatorSlug: "wave", operatorName: "Wave", networkCode: "wave_ci", requiresCustomerOtp: false },
  { countryCode: "CI", countryName: "Côte d’Ivoire", operatorSlug: "orange", operatorName: "Orange", networkCode: "orange_ci", requiresCustomerOtp: false },
  { countryCode: "CI", countryName: "Côte d’Ivoire", operatorSlug: "djamo", operatorName: "Djamo", networkCode: "djamo_ci", requiresCustomerOtp: false },
  { countryCode: "CG", countryName: "Congo-Brazzaville", operatorSlug: "mtn", operatorName: "MTN", networkCode: "mtn_cg", requiresCustomerOtp: false },
  { countryCode: "SN", countryName: "Sénégal", operatorSlug: "orange", operatorName: "Orange", networkCode: "orange_sn", requiresCustomerOtp: false },
  { countryCode: "SN", countryName: "Sénégal", operatorSlug: "wave", operatorName: "Wave", networkCode: "wave_sn", requiresCustomerOtp: false },
  { countryCode: "SN", countryName: "Sénégal", operatorSlug: "free", operatorName: "Free", networkCode: "free_sn", requiresCustomerOtp: false },
  { countryCode: "TG", countryName: "Togo", operatorSlug: "tmoney", operatorName: "Togocom / T-Money", networkCode: "togocom_tg", requiresCustomerOtp: false },
  { countryCode: "TG", countryName: "Togo", operatorSlug: "moov", operatorName: "Moov", networkCode: "moov_tg", requiresCustomerOtp: false },
] as const;

export const FEEXPAY_ENABLED_MARKET_CHANNELS = FEEXPAY_MARKET_CATALOG;

export const FEEXPAY_NIGERIA_BANK_CHANNELS: readonly FeexpayMarketChannel[] = [
  { countryCode: "NG", countryName: "Nigeria", operatorSlug: "bank_transfer_ng", operatorName: "Bank Transfer", networkCode: "bank_transfer_ng", requiresCustomerOtp: false },
  { countryCode: "NG", countryName: "Nigeria", operatorSlug: "pay_with_bank_ng", operatorName: "Pay with Bank", networkCode: "pay_with_bank_ng", requiresCustomerOtp: false },
] as const;

export const FEEXPAY_CARD_COUNTRIES = new Set(["BJ", "BF", "CI", "SN", "TG"]);

const FEEXPAY_CARD_COUNTRY_NAMES: Record<string, string> = {
  BJ: "Bénin",
  BF: "Burkina Faso",
  CI: "Côte d’Ivoire",
  SN: "Sénégal",
  TG: "Togo",
};

export const FEEXPAY_CARD_CHANNELS: readonly FeexpayMarketChannel[] = [...FEEXPAY_CARD_COUNTRIES].map(countryCode => ({
  countryCode,
  countryName: FEEXPAY_CARD_COUNTRY_NAMES[countryCode] ?? countryCode,
  operatorSlug: "feexpay_card",
  operatorName: "Carte bancaire",
  networkCode: "card",
  requiresCustomerOtp: false,
}));

export const FEEXPAY_PI_SPI_COUNTRIES = ["BJ", "BF", "CI", "GW", "ML", "NE", "SN", "TG"] as const;
const FEEXPAY_PI_SPI_COUNTRY_NAMES: Record<string, string> = {
  BJ: "Bénin",
  BF: "Burkina Faso",
  CI: "Côte d’Ivoire",
  GW: "Guinée-Bissau",
  ML: "Mali",
  NE: "Niger",
  SN: "Sénégal",
  TG: "Togo",
};

export const FEEXPAY_PI_SPI_CHANNELS: readonly FeexpayMarketChannel[] = FEEXPAY_PI_SPI_COUNTRIES.map(countryCode => ({
  countryCode,
  countryName: FEEXPAY_PI_SPI_COUNTRY_NAMES[countryCode] ?? countryCode,
  operatorSlug: "feexpay_pi_spi",
  operatorName: "FeexPay PI SPI",
  networkCode: "pi_spi",
  requiresCustomerOtp: false,
}));

export const FEEXPAY_ROUTE_CATALOG: readonly FeexpayMarketChannel[] = [
  ...FEEXPAY_MARKET_CATALOG,
  ...FEEXPAY_NIGERIA_BANK_CHANNELS,
  ...FEEXPAY_CARD_CHANNELS,
  ...FEEXPAY_PI_SPI_CHANNELS,
];

export const FEEXPAY_MOBILE_NETWORK_CODES = new Set(
  FEEXPAY_ENABLED_MARKET_CHANNELS.map(channel => channel.networkCode),
);
export const FEEXPAY_NETWORK_CODES = new Set(FEEXPAY_ROUTE_CATALOG.map(channel => channel.networkCode));

export type FeexpayOtpChallengeKind = "coris" | "bmo";

export function getFeexpayOtpChallengeKind(network: string): FeexpayOtpChallengeKind | null {
  if (network === "coris") return "coris";
  if (network === "bmo") return "bmo";
  return null;
}

export function feexpayRequiresOtpBeforeInitiation(network: string): boolean {
  return network === "orange_bf";
}

export function feexpayRequiresOtpAfterInitiation(network: string): boolean {
  return getFeexpayOtpChallengeKind(network) !== null;
}

const COUNTRY_NETWORKS: Record<string, Record<string, string>> = {};
for (const channel of FEEXPAY_ROUTE_CATALOG) {
  COUNTRY_NETWORKS[channel.countryCode] ??= {};
  const operatorSlug = channel.operatorSlug.toLowerCase().replace(/[^a-z0-9]/g, "");
  COUNTRY_NETWORKS[channel.countryCode][operatorSlug] = channel.networkCode;
  if (channel.operatorSlug === "tmoney") {
    COUNTRY_NETWORKS[channel.countryCode].togocom = channel.networkCode;
  }
}

export function isSupportedFeexpayCurrency(currencyCode: string): boolean {
  return ["XOF", "XAF", "NGN"].includes(currencyCode.trim().toUpperCase());
}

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
