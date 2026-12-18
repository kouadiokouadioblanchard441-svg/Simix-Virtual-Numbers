import { and, eq, sql } from "drizzle-orm";
import {
  db,
  fxProfitsTable,
  transactionsTable,
  usersTable,
} from "@workspace/db";
import { FeexpayClient, normalizeFeexpayStatus, type FeexpayPaymentResponse } from "./feexpay";
import { resolveFeexpayGatewayClient } from "./gateway-credentials";
import { sendDepositCreditAlert } from "./telegram";

export const FEEXPAY_DEPOSIT_PREFIX = "feexpay:";

export interface FeexpayOtpChallenge {
  kind: "coris" | "bmo";
  state: "initiating" | "awaiting_otp" | "confirming" | "confirmed" | "uncertain";
  expiresAt?: string;
}

export interface FeexpayDepositMeta {
  gatewayConfigId: string;
  network: string;
  countryCode: string;
  currencyCode: string;
  amountLocal: number;
  phoneNumber: string;
  idempotencyKey: string;
  providerReference?: string;
  otpChallenge?: FeexpayOtpChallenge;
  paymentUrl?: string;
  bankTransfer?: {
    amountExpected: number;
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode?: string;
    expiresAt: string;
  };
  message?: string;
}

export function makeFeexpayDepositId(trackingId: string): string {
  return `${FEEXPAY_DEPOSIT_PREFIX}${trackingId}`;
}

export function isFeexpayDeposit(externalDepositId: string): boolean {
  return externalDepositId.startsWith(FEEXPAY_DEPOSIT_PREFIX);
}

export function extractFeexpayTrackingId(externalDepositId: string): string | null {
  if (!isFeexpayDeposit(externalDepositId)) return null;
  const trackingId = externalDepositId.slice(FEEXPAY_DEPOSIT_PREFIX.length);
  return trackingId || null;
}

export function serializeFeexpayMeta(meta: FeexpayDepositMeta): string {
  const safeMeta = { ...meta } as FeexpayDepositMeta & {
    otp?: unknown;
    operatorOtp?: unknown;
  };
  delete safeMeta.otp;
  delete safeMeta.operatorOtp;
  return JSON.stringify(safeMeta);
}

export function parseFeexpayMeta(raw: string | null): FeexpayDepositMeta | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<FeexpayDepositMeta>;
    if (
      typeof value.gatewayConfigId !== "string" ||
      typeof value.network !== "string" ||
      typeof value.countryCode !== "string" ||
      typeof value.currencyCode !== "string" ||
      typeof value.amountLocal !== "number" ||
      !Number.isSafeInteger(value.amountLocal) ||
      typeof value.phoneNumber !== "string" ||
      typeof value.idempotencyKey !== "string" ||
      (value.providerReference !== undefined && typeof value.providerReference !== "string") ||
      (value.paymentUrl !== undefined && (typeof value.paymentUrl !== "string" || value.paymentUrl.length > 2048)) ||
      (value.message !== undefined && (typeof value.message !== "string" || value.message.length > 500)) ||
      (value.bankTransfer !== undefined && (
        !value.bankTransfer ||
        !Number.isSafeInteger(value.bankTransfer.amountExpected) ||
        typeof value.bankTransfer.accountName !== "string" ||
        value.bankTransfer.accountName.length > 120 ||
        typeof value.bankTransfer.accountNumber !== "string" ||
        value.bankTransfer.accountNumber.length > 40 ||
        typeof value.bankTransfer.bankName !== "string" ||
        value.bankTransfer.bankName.length > 80 ||
        (value.bankTransfer.bankCode !== undefined && (
          typeof value.bankTransfer.bankCode !== "string" || value.bankTransfer.bankCode.length > 32
        )) ||
        typeof value.bankTransfer.expiresAt !== "string" ||
        value.bankTransfer.expiresAt.length > 50
      )) ||
      (value.otpChallenge !== undefined && (
        !value.otpChallenge ||
        !["coris", "bmo"].includes(value.otpChallenge.kind) ||
        !["initiating", "awaiting_otp", "confirming", "confirmed", "uncertain"].includes(value.otpChallenge.state) ||
        (value.otpChallenge.expiresAt !== undefined && typeof value.otpChallenge.expiresAt !== "string")
      ))
    ) return null;
    return value as FeexpayDepositMeta;
  } catch {
    return null;
  }
}

export function feexpayStatusMatches(
  externalDepositId: string,
  meta: FeexpayDepositMeta,
  response: FeexpayPaymentResponse,
): boolean {
  const trackingId = extractFeexpayTrackingId(externalDepositId);
  if (!trackingId || !meta.providerReference || response.reference !== meta.providerReference) return false;

  if (response.amount !== undefined) {
    const amount = Number(response.amount);
    if (!Number.isFinite(amount) || amount !== meta.amountLocal) return false;
  }

  const responseCurrency = String(response.currency ?? "").trim().toUpperCase();
  if (responseCurrency && responseCurrency !== meta.currencyCode.toUpperCase()) return false;

  const responsePhone = String(response.phoneNumber ?? "").replace(/\D/g, "");
  if (responsePhone && meta.phoneNumber && responsePhone !== meta.phoneNumber.replace(/\D/g, "")) return false;

  return true;
}

export function normalizeFeexpayOutcome(
  externalDepositId: string,
  meta: FeexpayDepositMeta,
  response: FeexpayPaymentResponse,
): "completed" | "failed" | "pending" | null {
  if (!feexpayStatusMatches(externalDepositId, meta, response)) return null;
  return normalizeFeexpayStatus(response.status);
}

export async function updateFeexpayDepositMeta(
  externalDepositId: string,
  update: (meta: FeexpayDepositMeta) => FeexpayDepositMeta | null,
  database: typeof db | any = db,
): Promise<FeexpayDepositMeta | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const [deposit] = await database.select().from(transactionsTable)
      .where(and(
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.type, "recharge"),
      ))
      .limit(1);
    if (!deposit || deposit.status !== "pending") return null;

    const current = parseFeexpayMeta(deposit.gatewayMeta);
    if (!current || !isFeexpayDeposit(deposit.externalDepositId ?? "")) return null;
    const next = update(current);
    if (!next) return null;

    const [updated] = await database.update(transactionsTable)
      .set({ gatewayMeta: serializeFeexpayMeta(next) })
      .where(and(
        eq(transactionsTable.id, deposit.id),
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.status, "pending"),
        deposit.gatewayMeta === null
          ? sql`${transactionsTable.gatewayMeta} IS NULL`
          : eq(transactionsTable.gatewayMeta, deposit.gatewayMeta),
      ))
      .returning({ id: transactionsTable.id });
    if (updated) return next;
  }
  return null;
}

export async function persistFeexpayReference(
  externalDepositId: string,
  providerReference: string,
  database: typeof db | any = db,
): Promise<FeexpayDepositMeta | null> {
  if (!providerReference.trim()) return null;
  return updateFeexpayDepositMeta(externalDepositId, meta => {
    if (meta.providerReference && meta.providerReference !== providerReference) return null;
    return { ...meta, providerReference };
  }, database);
}

export async function getFeexpayClientForDeposit(meta: FeexpayDepositMeta): Promise<FeexpayClient | null> {
  return resolveFeexpayGatewayClient(meta.gatewayConfigId);
}

export async function settleVerifiedFeexpayDeposit(
  externalDepositId: string,
  response: FeexpayPaymentResponse,
  database: typeof db | any = db,
): Promise<{ settled: boolean; failed: boolean; transactionId?: string; userId?: string; amount?: number }> {
  const outcome = await database.transaction(async (tx: any) => {
    const [deposit] = await tx.select().from(transactionsTable)
      .where(and(
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.type, "recharge"),
      ))
      .for("update")
      .limit(1);
    if (!deposit || deposit.status !== "pending" || !isFeexpayDeposit(deposit.externalDepositId ?? "")) {
      return { settled: false, failed: false };
    }

    const meta = parseFeexpayMeta(deposit.gatewayMeta);
    const status = meta ? normalizeFeexpayOutcome(externalDepositId, meta, response) : null;
    if (!meta || !status || status === "pending") return { settled: false, failed: false };

    const nextStatus = status === "completed" ? "completed" : "failed";
    const [updated] = await tx.update(transactionsTable)
      .set({ status: nextStatus })
      .where(and(
        eq(transactionsTable.id, deposit.id),
        eq(transactionsTable.status, "pending"),
      ))
      .returning({ id: transactionsTable.id });
    if (!updated) return { settled: false, failed: false };

    if (status === "completed") {
      await tx.update(usersTable)
        .set({ balance: sql`${usersTable.balance} + ${deposit.amount}` })
        .where(eq(usersTable.id, deposit.userId));
      await tx.update(fxProfitsTable)
        .set({ status: "completed" })
        .where(eq(fxProfitsTable.transactionId, deposit.id));
      return {
        settled: true,
        failed: false,
        transactionId: deposit.id,
        userId: deposit.userId,
        amount: deposit.amount,
      };
    }

    await tx.update(fxProfitsTable)
      .set({ status: "failed" })
      .where(eq(fxProfitsTable.transactionId, deposit.id));
    return { settled: false, failed: true, transactionId: deposit.id };
  });

  if (database === db && outcome.settled && outcome.transactionId && outcome.userId && outcome.amount !== undefined) {
    void sendDepositCreditAlert({
      userId: outcome.userId,
      amount: outcome.amount,
      gateway: "FeexPay",
      operator: "Mobile Money",
      transactionId: outcome.transactionId,
    });
  }
  return outcome;
}

export async function failRejectedFeexpayDeposit(
  externalDepositId: string,
  database: typeof db | any = db,
): Promise<boolean> {
  return database.transaction(async (tx: any) => {
    const [deposit] = await tx.select().from(transactionsTable)
      .where(and(
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.type, "recharge"),
      ))
      .for("update")
      .limit(1);
    if (!deposit || deposit.status !== "pending" || !isFeexpayDeposit(deposit.externalDepositId ?? "")) {
      return false;
    }
    const [updated] = await tx.update(transactionsTable)
      .set({ status: "failed" })
      .where(and(
        eq(transactionsTable.id, deposit.id),
        eq(transactionsTable.status, "pending"),
      ))
      .returning({ id: transactionsTable.id });
    if (!updated) return false;
    await tx.update(fxProfitsTable)
      .set({ status: "failed" })
      .where(eq(fxProfitsTable.transactionId, deposit.id));
    return true;
  });
}
