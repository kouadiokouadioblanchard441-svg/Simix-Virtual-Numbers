import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  countriesTable,
  db,
  payoutsTable,
  referralWithdrawalsTable,
  usersTable,
} from "@workspace/db";
import {
  ClapayClient,
  clapayOperatorSupportsMethod,
  formatClapayPhone,
  type ClapayCashoutResponse,
} from "./clapay";
import { resolveClapayCredentials } from "./gateway-credentials";
import { logger } from "./logger";
import {
  canonicalPayoutAmount,
  claimInitialPayoutInitiation,
  finalizePayoutInStore,
  reconcileClapaySignature,
  registerPayoutInStore,
  type PayoutIdentity,
  type PayoutInitiationClaimStore,
  type PayoutLedgerStore,
  type PayoutLedgerRecord,
  type ClapaySignatureRecoveryStore,
  type PayoutSettlementStore,
} from "./payout-ledger-core";

export type PayoutGateway = PayoutIdentity["gateway"];
export type { PayoutIdentity } from "./payout-ledger-core";
const canonicalAmount = canonicalPayoutAmount;

export function normalizePayoutRecord(payout: typeof payoutsTable.$inferSelect) {
  return {
    id: payout.id,
    gateway: payout.gateway === "clapay" ? "clapay" as const : "archived" as const,
    status: payout.status as "pending" | "completed" | "failed",
    amount: payout.amount,
    currency: payout.currency,
    countryCode: payout.country,
    phoneNumber: payout.phone,
    providerCode: payout.provider,
    externalId: payout.externalId,
    ...(payout.signature ? { signature: payout.signature } : {}),
    ...(payout.failureReason ? { failureReason: payout.failureReason } : {}),
    createdAt: payout.createdAt,
    updatedAt: payout.updatedAt,
    ...(payout.referralWithdrawalId ? { referralWithdrawalId: payout.referralWithdrawalId } : {}),
  };
}

export type RegisterPayoutResult =
  | { kind: "created"; payout: typeof payoutsTable.$inferSelect }
  | { kind: "existing"; payout: typeof payoutsTable.$inferSelect }
  | { kind: "conflict"; payout?: typeof payoutsTable.$inferSelect };

/** Persist the payout identity before contacting the provider. */
export async function registerPayout(identity: PayoutIdentity): Promise<RegisterPayoutResult> {
  return registerPayoutInStore(payoutLedgerStore, identity, {
    id: randomUUID(),
    externalId: randomUUID(),
  });
}

const payoutLedgerStore: PayoutLedgerStore = {
  async insertIfAbsent(record) {
    const [inserted] = await db.insert(payoutsTable).values(record).onConflictDoNothing().returning();
    return inserted ?? null;
  },
  async findByIdempotencyKey(key) {
    const [record] = await db.select().from(payoutsTable)
      .where(eq(payoutsTable.idempotencyKey, key)).limit(1);
    return record ?? null;
  },
};

const payoutInitiationClaims: PayoutInitiationClaimStore = {
  async claimInitialInitiation(payoutId, at) {
    const [claimed] = await db.update(payoutsTable).set({
      initiationClaimedAt: at,
      updatedAt: at,
    }).where(and(
      eq(payoutsTable.id, payoutId),
      eq(payoutsTable.status, "pending"),
      isNull(payoutsTable.initiationClaimedAt),
    )).returning({ id: payoutsTable.id });
    return Boolean(claimed);
  },
};

export async function getPayoutById(id: string) {
  const [payout] = await db.select().from(payoutsTable)
    .where(eq(payoutsTable.id, id)).limit(1);
  return payout ?? null;
}

export async function initiatePayout(
  payout: typeof payoutsTable.$inferSelect,
  operatorOtp?: string,
): Promise<void> {
  if (payout.status !== "pending" || payout.gateway !== "clapay") return;
  /* Clapay does not provide an idempotent initiation key. Never resubmit a
     claimed attempt; a lost response can recover its signature from an
     authenticated status lookup after the provider's callback. */
  if (payout.signature) return;
  const credentials = await resolveClapayCredentials();
  if (!credentials) throw new Error("Clapay non configuré");
  const claimed = await claimInitialPayoutInitiation(payoutInitiationClaims, payout.id);
  if (!claimed) return;
  const client = new ClapayClient(credentials.token, credentials.baseUrl);
  const appUrl = process.env.APP_URL?.replace(/\/$/, "") ?? "https://simix.site";
  let response: ClapayCashoutResponse;
  try {
    response = await client.initiateCashout({
      transaction_id: payout.externalId,
      additional_infos: { customer_phone: payout.phone },
      amount: Math.floor(Number(payout.amount)),
      callback_url: `${appUrl}/api/payouts/clapay/webhook`,
      return_url: `${appUrl}/admin/payouts`,
      country_code: payout.country,
      operators_code: [payout.provider],
      method: "CASHIN",
      tunnel: "API",
      ...(operatorOtp ? { operator_otp: operatorOtp } : {}),
    });
  } catch (error) {
    /* The provider may have accepted this request; do not retry initiation. */
    logger.warn({ payoutId: payout.id, err: (error as Error).message }, "[payout] Clapay initiation outcome unknown; retained pending");
    throw error;
  }
  if (!response.signature) {
    logger.warn({ payoutId: payout.id }, "[payout] Clapay returned no signature; retained pending");
    return;
  }
  const [saved] = await db.update(payoutsTable).set({
    signature: response.signature,
    updatedAt: new Date(),
  }).where(and(
    eq(payoutsTable.id, payout.id),
    eq(payoutsTable.status, "pending"),
    isNull(payoutsTable.signature),
  )).returning({ signature: payoutsTable.signature });
  if (!saved) {
    const current = await getPayoutById(payout.id);
    if (current?.signature !== response.signature) {
      logger.error({ payoutId: payout.id }, "[payout] Clapay response signature conflicts with already verified signature");
    }
  }
}

/**
 * Apply a terminal transition exactly once. Referral reservation is settled in
 * the same transaction: completed => paid; failed => rejected and refunded.
 */
export async function finalizePayout(
  payoutId: string,
  status: "completed" | "failed",
  failureReason?: string,
): Promise<typeof payoutsTable.$inferSelect | null> {
  return finalizePayoutInStore(payoutSettlementStore, payoutId, status, failureReason);
}

const payoutSettlementStore: PayoutSettlementStore = {
  transaction: (work) => db.transaction(async (tx) => work({
    async lockPayout(id) {
      const [payout] = await tx.select().from(payoutsTable)
        .where(eq(payoutsTable.id, id)).for("update");
      return payout ?? null;
    },
    async markPayoutTerminal(id, status, reason, at) {
      const [payout] = await tx.update(payoutsTable).set({
        status,
        failureReason: reason,
        updatedAt: at,
        completedAt: at,
      }).where(and(eq(payoutsTable.id, id), eq(payoutsTable.status, "pending"))).returning();
      return payout ?? null;
    },
    async lockReferralWithdrawal(id) {
      const [withdrawal] = await tx.select({
        id: referralWithdrawalsTable.id,
        userId: referralWithdrawalsTable.userId,
        amount: referralWithdrawalsTable.amount,
        status: referralWithdrawalsTable.status,
        adminNote: referralWithdrawalsTable.adminNote,
      }).from(referralWithdrawalsTable)
        .where(eq(referralWithdrawalsTable.id, id)).for("update");
      return withdrawal ?? null;
    },
    async markReferralWithdrawalTerminal(id, status, adminNote, actorId, at) {
      const changed = await tx.update(referralWithdrawalsTable).set({
        status,
        adminNote,
        processedBy: actorId,
        processedAt: at,
      }).where(and(
        eq(referralWithdrawalsTable.id, id),
        eq(referralWithdrawalsTable.status, "pending"),
      )).returning({ id: referralWithdrawalsTable.id });
      return changed.length > 0;
    },
    async refundReferralBalance(userId, amount) {
      await tx.update(usersTable)
        .set({ referralBalance: sql`${usersTable.referralBalance} + ${amount}` })
        .where(eq(usersTable.id, userId));
    },
  })),
};

const clapaySignatureRecoveryStore: ClapaySignatureRecoveryStore = {
  async persistSignatureIfUnclaimed(payoutId, signature) {
    const [persisted] = await db.update(payoutsTable).set({
      signature,
      updatedAt: new Date(),
    }).where(and(
      eq(payoutsTable.id, payoutId),
      eq(payoutsTable.gateway, "clapay"),
      eq(payoutsTable.status, "pending"),
      isNull(payoutsTable.signature),
    )).returning();
    return persisted ?? getPayoutById(payoutId);
  },
  getPayout: getPayoutById as (id: string) => Promise<PayoutLedgerRecord | null>,
  finalizePayout,
};

export async function refreshPayout(
  payoutId: string,
  callbackSignature?: string,
): Promise<typeof payoutsTable.$inferSelect | null> {
  const payout = await getPayoutById(payoutId);
  if (!payout || payout.status !== "pending" || payout.gateway !== "clapay") return payout;
  try {
    if (payout.signature || callbackSignature) {
      const credentials = await resolveClapayCredentials();
      if (!credentials) throw new Error("Clapay non configuré");
      const client = new ClapayClient(credentials.token, credentials.baseUrl);
      await reconcileClapaySignature(
        clapaySignatureRecoveryStore,
        payout,
        callbackSignature,
        async (signature) => client.checkPaymentStatus(signature) as Promise<Record<string, unknown>>,
      );
    }
  } catch (error) {
    logger.warn({
      payoutId,
      gateway: payout.gateway === "clapay" ? "clapay" : "archived",
      err: (error as Error).message,
    }, "[payout] Reconciliation check failed");
  } finally {
    await db.update(payoutsTable).set({ updatedAt: new Date() })
      .where(and(eq(payoutsTable.id, payout.id), eq(payoutsTable.status, "pending")));
  }
  return getPayoutById(payoutId);
}

export class PayoutValidationError extends Error {
  constructor(message: string, public readonly httpStatus: number) {
    super(message);
  }
}

export async function resolveClapayReferralPayout(countryCode: string, operatorSlug: string, phone: string, amount: number) {
  const country = countryCode.trim().toUpperCase();
  const credentials = await resolveClapayCredentials();
  if (!credentials) throw new Error("Clapay non configuré");
  const client = new ClapayClient(credentials.token, credentials.baseUrl);
  const [countryRecord] = await db.select({ dialCode: countriesTable.dialCode })
    .from(countriesTable).where(eq(countriesTable.code, country)).limit(1);
  if (!countryRecord) throw new PayoutValidationError("Pays introuvable", 422);
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = normalize(operatorSlug);
  if (!wanted) throw new PayoutValidationError("Opérateur invalide", 422);
  const operators = await client.getOperators(country);
  const eligible = operators.filter(op => clapayOperatorSupportsMethod(op, "CASHIN"));
  const operator = eligible.find(op => normalize(op.codeoperator) === wanted) ??
    eligible.find(op => {
      const code = normalize(op.codeoperator);
      const name = normalize(op.name);
      return wanted === name || wanted.includes(name) || name.includes(wanted) ||
        (code.length > 2 && (wanted.startsWith(code) || wanted.endsWith(code)));
    });
  if (!operator || !clapayOperatorSupportsMethod(operator, "CASHIN")) {
    throw new PayoutValidationError("L'opérateur Clapay sélectionné ne prend pas en charge les payouts CASHIN.", 422);
  }
  const formattedPhone = formatClapayPhone(phone, countryRecord.dialCode, country);
  if (!formattedPhone.replace(/\D/g, "").length) throw new PayoutValidationError("Numéro de téléphone invalide", 422);
  const countries = await client.getCountries(country);
  const countryCurrency = countries.find(c => c.code.toUpperCase() === country)?.currency;
  const currency = countryCurrency;
  if (!currency) throw new PayoutValidationError("Devise du pays non disponible", 422);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new PayoutValidationError("Montant invalide", 400);
  return {
    phone: formattedPhone,
    provider: operator.codeoperator,
    country,
    currency: currency.toUpperCase(),
    amount: String(amount),
    operatorRequiresOtp: operator.otpstarter?.CASHIN === true,
  };
}

export async function payoutForReferralWithdrawal(withdrawalId: string) {
  const [payout] = await db.select().from(payoutsTable)
    .where(eq(payoutsTable.referralWithdrawalId, withdrawalId)).limit(1);
  return payout ?? null;
}