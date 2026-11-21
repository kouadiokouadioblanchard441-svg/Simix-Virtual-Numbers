import { and, eq, sql } from "drizzle-orm";
import {
  db,
  fxProfitsTable,
  transactionsTable,
  usersTable,
} from "@workspace/db";
import { logger } from "./logger";
import { sendDepositCreditAlert } from "./telegram";
import type { BanffPayTransactionStatus } from "./banffpay";

export const BANFFPAY_DEPOSIT_PREFIX = "banffpay:";

export interface BanffPayDepositMeta {
  gatewayConfigId: string;
  merchantTransactionId: string;
  countryCode: string;
  currencyCode: string;
  amountLocal: number;
  paymentCode: string;
  paymentProvider?: string;
}

export function makeBanffPayDepositId(merchantTransactionId: string): string {
  return `${BANFFPAY_DEPOSIT_PREFIX}${merchantTransactionId}`;
}

export function isBanffPayDeposit(externalDepositId: string): boolean {
  return externalDepositId.startsWith(BANFFPAY_DEPOSIT_PREFIX);
}

export function extractBanffPayTransactionId(externalDepositId: string): string | null {
  if (!isBanffPayDeposit(externalDepositId)) return null;
  const id = externalDepositId.slice(BANFFPAY_DEPOSIT_PREFIX.length);
  return id.length > 0 ? id : null;
}

export function serializeBanffPayMeta(meta: BanffPayDepositMeta): string {
  return JSON.stringify(meta);
}

export function parseBanffPayMeta(raw: string | null): BanffPayDepositMeta | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<BanffPayDepositMeta>;
    if (
      typeof value.gatewayConfigId !== "string" ||
      typeof value.merchantTransactionId !== "string" ||
      typeof value.countryCode !== "string" ||
      typeof value.currencyCode !== "string" ||
      typeof value.amountLocal !== "number" ||
      !Number.isSafeInteger(value.amountLocal) ||
      typeof value.paymentCode !== "string" ||
      (value.paymentProvider !== undefined && typeof value.paymentProvider !== "string")
    ) return null;
    return value as BanffPayDepositMeta;
  } catch {
    return null;
  }
}

export function getBanffPayStatusCode(status: BanffPayTransactionStatus): string {
  return String(status.statusCode ?? "").trim();
}

export function banffPayStatusMatches(
  deposit: { externalDepositId: string | null; amount: number; gatewayMeta: string | null },
  status: BanffPayTransactionStatus,
  meta: BanffPayDepositMeta,
): boolean {
  const trackingId = deposit.externalDepositId
    ? extractBanffPayTransactionId(deposit.externalDepositId)
    : null;
  if (
    !trackingId ||
    trackingId !== meta.merchantTransactionId ||
    status.merchantTransactionId !== trackingId
  ) return false;

  /*
   * BanffPay's documented GET /v1/api/report/transactionId/:id response only
   * includes statusCode, merchantTransactionId, paymentReference and remarks;
   * it does not echo amount/country/currency. The query is authenticated and
   * keyed by the unique merchantTransactionId created for this stored deposit,
   * so reconcile against that exact ID and credit only the local amount stored
   * before initiating the charge.
   */
  if (getBanffPayStatusCode(status) !== "00") return false;
  return Number.isSafeInteger(meta.amountLocal) && meta.amountLocal > 0 &&
    Boolean(meta.countryCode.trim() && meta.currencyCode.trim() && meta.paymentCode.trim()) &&
    Number.isSafeInteger(deposit.amount) && deposit.amount > 0;
}

export async function settleVerifiedBanffPayDeposit(
  externalDepositId: string,
  status: BanffPayTransactionStatus,
  database: typeof db = db,
): Promise<{ settled: boolean; transactionId?: string; userId?: string; amount?: number }> {
  const outcome = await database.transaction(async (tx) => {
    const [deposit] = await tx.select().from(transactionsTable)
      .where(and(
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.type, "recharge"),
      ))
      .for("update")
      .limit(1);
    if (!deposit || deposit.status !== "pending" || !isBanffPayDeposit(deposit.externalDepositId ?? "")) {
      return { settled: false };
    }

    const meta = parseBanffPayMeta(deposit.gatewayMeta);
    if (!meta || !banffPayStatusMatches(deposit, status, meta)) {
      logger.warn({ transactionId: deposit.id }, "[BanffPay] Status evidence did not match the stored deposit");
      return { settled: false };
    }

    const [completed] = await tx.update(transactionsTable)
      .set({ status: "completed" })
      .where(and(
        eq(transactionsTable.id, deposit.id),
        eq(transactionsTable.status, "pending"),
      ))
      .returning({ id: transactionsTable.id });
    if (!completed) return { settled: false };

    await tx.update(usersTable)
      .set({ balance: sql`${usersTable.balance} + ${deposit.amount}` })
      .where(eq(usersTable.id, deposit.userId));
    await tx.update(fxProfitsTable)
      .set({ status: "completed" })
      .where(eq(fxProfitsTable.transactionId, deposit.id));
    return {
      settled: true,
      transactionId: deposit.id,
      userId: deposit.userId,
      amount: deposit.amount,
    };
  });

  if (database === db && outcome.settled && outcome.transactionId && outcome.userId && outcome.amount !== undefined) {
    void sendDepositCreditAlert({
      userId: outcome.userId,
      amount: outcome.amount,
      gateway: "BanffPay",
      operator: "Mobile Money",
      transactionId: outcome.transactionId,
    });
  }
  return outcome;
}

export async function failVerifiedBanffPayDeposit(
  externalDepositId: string,
  status: BanffPayTransactionStatus,
  database: typeof db = db,
): Promise<boolean> {
  if (
    getBanffPayStatusCode(status) !== "99" ||
    status.merchantTransactionId !== extractBanffPayTransactionId(externalDepositId)
  ) return false;

  return markPendingBanffPayDepositFailed(externalDepositId, database);
}

export async function failRejectedBanffPayDeposit(
  externalDepositId: string,
  database: typeof db = db,
): Promise<boolean> {
  return markPendingBanffPayDepositFailed(externalDepositId, database);
}

async function markPendingBanffPayDepositFailed(
  externalDepositId: string,
  database: typeof db,
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const [deposit] = await tx.select().from(transactionsTable)
      .where(and(
        eq(transactionsTable.externalDepositId, externalDepositId),
        eq(transactionsTable.type, "recharge"),
        eq(transactionsTable.status, "pending"),
      ))
      .for("update")
      .limit(1);
    if (!deposit || !isBanffPayDeposit(deposit.externalDepositId ?? "")) return false;
    const [failed] = await tx.update(transactionsTable)
      .set({ status: "failed" })
      .where(and(
        eq(transactionsTable.id, deposit.id),
        eq(transactionsTable.status, "pending"),
      ))
      .returning({ id: transactionsTable.id });
    if (!failed) return false;
    await tx.update(fxProfitsTable)
      .set({ status: "failed" })
      .where(eq(fxProfitsTable.transactionId, deposit.id));
    return true;
  });
}
