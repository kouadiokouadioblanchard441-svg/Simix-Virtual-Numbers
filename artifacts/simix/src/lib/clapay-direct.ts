/* Helpers for direct (API mode) Clapay wallet payments. Never stores operatorOtp. */
import { neutralizePaymentAggregatorNames } from "./payment-copy";

export const PENDING_KEY = "simix_pending_deposit";

export interface PaymentOptions {
  gateway: string;
  requiresOtp: boolean;
  otpAfterInitiation: boolean;
  instruction: string | null;
  operatorCode: string | null;
  banks: Array<{ code: string; name: string }>;
}

export interface DirectAction {
  operatorPaymentUrl: string | null;
  paymentOtp: string | null;
  message: string | null;
  bankTransfer: {
    amountExpected: number;
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode?: string;
    expiresAt: string;
  } | null;
}

export function mergeDirectActions(previous: DirectAction, next: DirectAction, nowMs = Date.now()): DirectAction {
  const previousBankTransferExpiresAt = previous.bankTransfer
    ? Date.parse(previous.bankTransfer.expiresAt)
    : Number.NaN;
  const previousBankTransfer = Number.isFinite(previousBankTransferExpiresAt) &&
    previousBankTransferExpiresAt > nowMs
    ? previous.bankTransfer
    : null;
  const invalidBankTransferMessage = !!next.message &&
    /coordonnées temporaires|compte temporaire/i.test(next.message);
  return {
    operatorPaymentUrl: next.operatorPaymentUrl ?? previous.operatorPaymentUrl,
    paymentOtp: next.paymentOtp ?? previous.paymentOtp,
    message: next.message ?? previous.message,
    bankTransfer: next.bankTransfer ?? (invalidBankTransferMessage ? null : previousBankTransfer),
  };
}

export interface StoredPending {
  depositId: string;
  methodSlug: string;
  methodName: string;
  methodColor: string;
  localAmount: number;
  currencyCode: string;
  message: string | null;
}

export function savePendingDeposit(data: StoredPending) {
  const safeData = data.methodSlug === "bank_transfer_ng" ? { ...data, message: null } : data;
  try { sessionStorage.setItem(PENDING_KEY, JSON.stringify(safeData)); } catch { /* ignore */ }
}
export function loadPendingDeposit(): StoredPending | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredPending & {
      paymentOtp?: string | null;
      operatorPaymentUrl?: string | null;
      paymentUrl?: string | null;
    };
    const bankTransfer = parsed.methodSlug === "bank_transfer_ng";
    if ("paymentOtp" in parsed || "operatorPaymentUrl" in parsed || "paymentUrl" in parsed || (bankTransfer && parsed.message)) {
      const {
        paymentOtp: _paymentOtp,
        operatorPaymentUrl: _operatorPaymentUrl,
        paymentUrl: _paymentUrl,
        ...safeData
      } = parsed;
      if (bankTransfer) safeData.message = null;
      sessionStorage.setItem(PENDING_KEY, JSON.stringify(safeData));
      return safeData;
    }
    return parsed;
  } catch { return null; }
}
export function clearPendingDeposit() {
  try { sessionStorage.removeItem(PENDING_KEY); } catch { /* ignore */ }
}

/** Only https URLs are ever offered to the user. */
export function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

export function asText(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function asNigeriaBankTransfer(value: unknown): DirectAction["bankTransfer"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const transfer = value as Record<string, unknown>;
  const amountExpected = Number(transfer.amountExpected);
  const accountName = asText(transfer.accountName);
  const accountNumber = asText(transfer.accountNumber);
  const bankName = asText(transfer.bankName);
  const expiresAt = asText(transfer.expiresAt);
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (
    !Number.isSafeInteger(amountExpected) || amountExpected <= 0 ||
    !accountName || accountName.length > 120 ||
    !accountNumber || !/^[A-Za-z0-9-]{1,40}$/.test(accountNumber) ||
    !bankName || bankName.length > 80 ||
    !expiresAt || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()
  ) return null;
  const bankCode = typeof transfer.bankCode === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(transfer.bankCode)
    ? transfer.bankCode
    : undefined;
  return {
    amountExpected,
    accountName,
    accountNumber,
    bankName,
    ...(bankCode ? { bankCode } : {}),
    expiresAt,
  };
}

export function toDirectAction(d: { operatorPaymentUrl?: unknown; paymentOtp?: unknown; message?: unknown } | Record<string, unknown> | null | undefined): DirectAction {
  const fields = d as Record<string, unknown> | null | undefined;
  const bankTransferPayload = fields?.bankTransfer;
  const bankTransfer = asNigeriaBankTransfer(bankTransferPayload);
  const hasBankTransferPayload = !!bankTransferPayload &&
    typeof bankTransferPayload === "object" &&
    !Array.isArray(bankTransferPayload);
  return {
    operatorPaymentUrl: safeHttpsUrl(fields?.operatorPaymentUrl)
      ?? safeHttpsUrl(fields?.payment_url_operator)
      ?? (fields?.paymentMode === "API" ? safeHttpsUrl(fields?.payment_url) : null),
    paymentOtp: asText(d?.paymentOtp),
    message: hasBankTransferPayload && !bankTransfer
      ? "Les coordonnées temporaires ne sont plus valides. Ne faites pas de virement; contactez le support."
      : asText(d?.message),
    bankTransfer,
  };
}

function apiBase() {
  return import.meta.env.BASE_URL.replace(/\/$/, "");
}

async function readError(res: Response, fallback: string): Promise<Error> {
  let msg = fallback;
  try {
    const j = await res.json() as { message?: string; error?: string };
    msg = j.message || j.error || fallback;
  } catch { /* ignore */ }
  return new Error(msg);
}

export async function fetchPaymentOptions(countryCode: string, methodSlug: string): Promise<PaymentOptions> {
  const qs = new URLSearchParams({ countryCode, methodSlug });
  const res = await fetch(`${apiBase()}/api/wallet/payment-options?${qs}`, { credentials: "include" });
  if (!res.ok) throw await readError(res, "Impossible de vérifier ce mode de paiement");
  const j = await res.json() as Partial<PaymentOptions>;
  return {
    gateway: String(j.gateway ?? ""),
    requiresOtp: j.requiresOtp === true,
    otpAfterInitiation: j.otpAfterInitiation === true,
    instruction: asText(j.instruction),
    operatorCode: asText(j.operatorCode),
    banks: Array.isArray(j.banks)
      ? j.banks.filter((bank): bank is { code: string; name: string } =>
          !!bank &&
          typeof bank === "object" &&
          typeof (bank as Record<string, unknown>).code === "string" &&
          typeof (bank as Record<string, unknown>).name === "string",
        )
      : [],
  };
}

export async function confirmFeexpayOtp(depositId: string, otp: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${apiBase()}/api/wallet/deposit/${encodeURIComponent(depositId)}/feexpay/confirm`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ otp }),
  });
  if (!res.ok) {
    let message = "Impossible de confirmer le code reçu.";
    try {
      const body = await res.json() as { error?: string; message?: string };
      message = body.error || body.message || message;
    } catch { /* retain safe fallback */ }
    const error = new Error(neutralizePaymentAggregatorNames(message)) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return res.json() as Promise<Record<string, unknown>>;
}

export async function fetchDepositStatus(depositId: string): Promise<Record<string, unknown> & { status: string }> {
  const res = await fetch(`${apiBase()}/api/wallet/deposit/${encodeURIComponent(depositId)}/status`, { credentials: "include" });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

export class CancelError extends Error {
  completed: boolean;
  constructor(message: string, completed: boolean) { super(message); this.completed = completed; }
}

export async function cancelDeposit(depositId: string): Promise<"completed" | "cancelled"> {
  const res = await fetch(`${apiBase()}/api/wallet/deposit/${encodeURIComponent(depositId)}/cancel`, {
    method: "POST", credentials: "include",
  });
  if (res.ok) {
    const result = await res.json() as { status?: string };
    if (result.status === "completed") return "completed";
    if (["failed", "cancelled", "expired"].includes(result.status ?? "")) return "cancelled";
    throw new CancelError("L'annulation n'a pas été confirmée. Le paiement reste en attente.", false);
  }
  let msg = "Annulation impossible pour le moment";
  let completed = false;
  try {
    const j = await res.json() as { message?: string; error?: string; status?: string };
    msg = j.message || j.error || msg;
    completed = j.status === "completed";
  } catch { /* ignore */ }
  throw new CancelError(msg, completed);
}

/** Inspect generated mutator error (ApiError: status + data). */
export function readRechargeError(e: unknown): { message: string; status: number | null; depositId: string | null; pending: boolean; requiresOtp: boolean; action: DirectAction } {
  const err = e as { message?: string; status?: number; data?: Record<string, unknown> | null };
  const data = err?.data && typeof err.data === "object" ? err.data : null;
  const depositId = data && typeof data.depositId === "string" ? data.depositId : null;
  return {
    message: asText(data?.message) ?? asText(data?.error) ?? err?.message ?? "Une erreur est survenue lors du paiement.",
    status: typeof err?.status === "number" ? err.status : null,
    depositId,
    pending: data?.pending === true || !!depositId,
    requiresOtp: data?.requiresOtp === true,
    action: toDirectAction(data),
  };
}
