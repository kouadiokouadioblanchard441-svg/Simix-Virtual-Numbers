import { and, asc, eq, gt, like } from "drizzle-orm";
import { db, transactionsTable, usersTable } from "@workspace/db";
import { logger } from "./logger";
import { getBanffPayClient } from "./wallet-gateway";
import {
  failVerifiedBanffPayDeposit,
  getBanffPayStatusCode,
  parseBanffPayMeta,
  settleVerifiedBanffPayDeposit,
} from "./banffpay-settlement";
import { creditReferralDepositCommission } from "./referral-commission";
import { createRotatingBatchReader } from "./rotating-batch";

const RECONCILE_INTERVAL_MS = 60 * 1000;
const BATCH_SIZE = 40;
const readPendingBatch = createRotatingBatchReader(async (afterId, limit) =>
  db.select().from(transactionsTable)
    .where(and(
      eq(transactionsTable.status, "pending"),
      eq(transactionsTable.type, "recharge"),
      like(transactionsTable.externalDepositId, "banffpay:%"),
      afterId ? gt(transactionsTable.id, afterId) : undefined,
    ))
    .orderBy(asc(transactionsTable.id))
    .limit(limit), BATCH_SIZE);

async function reconcilePendingBanffPayTransactions(): Promise<void> {
  const pending = await readPendingBatch();
  for (const deposit of pending) {
    const externalDepositId = deposit.externalDepositId ?? "";
    const meta = parseBanffPayMeta(deposit.gatewayMeta);
    if (!meta) {
      logger.warn({ transactionId: deposit.id }, "[BanffPay Reconcile] Missing or invalid stored payment metadata");
      continue;
    }
    try {
      const context = await getBanffPayClient(meta.gatewayConfigId);
      if (!context) continue;
      const status = await context.client.getTransactionStatus(meta.merchantTransactionId);
      const statusCode = getBanffPayStatusCode(status);
      if (statusCode === "00") {
        const outcome = await settleVerifiedBanffPayDeposit(externalDepositId, status);
        if (outcome.settled && outcome.userId && outcome.amount !== undefined) {
          const [owner] = await db.select({ referredBy: usersTable.referredBy })
            .from(usersTable).where(eq(usersTable.id, outcome.userId)).limit(1);
          void creditReferralDepositCommission({
            depositorId: outcome.userId,
            referredBy: owner?.referredBy,
            depositAmount: outcome.amount,
            sourceLabel: deposit.method ?? "Mobile Money",
          });
          logger.info({ transactionId: deposit.id }, "[BanffPay Reconcile] Verified payment settled");
        }
      } else if (statusCode === "99") {
        const failed = await failVerifiedBanffPayDeposit(externalDepositId, status);
        if (failed) logger.info({ transactionId: deposit.id }, "[BanffPay Reconcile] Verified payment failure recorded");
      }
    } catch (error) {
      logger.warn(
        { transactionId: deposit.id, error: (error as Error).message },
        "[BanffPay Reconcile] Status verification failed; remains pending",
      );
    }
  }
}

let reconcileTimer: NodeJS.Timeout | null = null;
let reconcileRunning = false;

export function startBanffPayReconciliation(): void {
  if (reconcileTimer) return;
  logger.info({ intervalMs: RECONCILE_INTERVAL_MS }, "[BanffPay Reconcile] Background reconciliation started");
  reconcileTimer = setInterval(() => {
    if (reconcileRunning) return;
    reconcileRunning = true;
    reconcilePendingBanffPayTransactions()
      .catch(error => logger.error({ error: (error as Error).message }, "[BanffPay Reconcile] Unhandled error"))
      .finally(() => { reconcileRunning = false; });
  }, RECONCILE_INTERVAL_MS);
}

export function stopBanffPayReconciliation(): void {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
}
