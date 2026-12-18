import { Router, type IRouter, type Request, type Response } from "express";
import { asc, desc, eq, sql, and, inArray, like } from "drizzle-orm";
import {
  db,
  paymentMethodsTable,
  mobileOperatorsTable,
  transactionsTable,
  usersTable,
  countryPaymentConfigsTable,
  countriesTable,
  systemSettingsTable,
  currenciesTable,
  paymentRouteLogsTable,
} from "@workspace/db";
import { RechargeWalletBody } from "@workspace/api-zod";
import { requireAuth } from "../lib/auth";
import { toPaymentMethod, toTransaction } from "../lib/serializers";
import {
  type PawaPayDepositCallback,
  generateDepositId,
  buildMSISDN,
  getProviderForCountry,
  verifyContentDigest,
  COUNTRY_CURRENCY,
} from "../lib/pawapay";
import {
  getPawaPayClientForDeposit,
  failPawaPayDeposit,
  makePawaPayGatewayMeta,
  verifyAndSettlePawaPayDeposit,
} from "../lib/pawapay-settlement";
import { createPendingDepositWithFx, isValidClapayLocalAmount } from "../lib/wallet-deposit";
import {
  makeClapayDepositId,
  isClapayDeposit,
  extractClapayTransactionId,
  serializeClapayMeta,
  parseClapayMeta,
  formatClapayPhone,
  isClapayCancellationAcknowledged,
  clapayOperatorRequiresOtp,
  getClapayOperatorPaymentUrl,
  CLAPAY_TERMINAL_SUCCESS,
  normalizeClapayStatus,
  type ClapayWebhookPayload,
} from "../lib/clapay";
import {
  failClapayDeposit,
  getClapayDepositMeta,
  getClapayActionFields,
  getVerifiedClapayStatus,
  persistClapayDepositMeta,
  settleVerifiedClapayDeposit,
  type NormalizedClapayGatewayMeta,
} from "../lib/clapay-settlement";
import {
  BanffPayCollectionConfigError,
  formatBanffPayMsisdn,
  isValidBanffPayLocalAmount,
  resolveBanffPayCollectionConfig,
} from "../lib/banffpay-collection";
import {
  failVerifiedBanffPayDeposit,
  failRejectedBanffPayDeposit,
  getBanffPayStatusCode,
  isBanffPayDeposit,
  makeBanffPayDepositId,
  parseBanffPayMeta,
  serializeBanffPayMeta,
  settleVerifiedBanffPayDeposit,
} from "../lib/banffpay-settlement";
import {
  FeexpayApiError,
  feexpayRequiresOtpAfterInitiation,
  feexpayRequiresOtpBeforeInitiation,
  getFeexpayOtpChallengeKind,
  getFeexpayNetworkCode,
  FEEXPAY_PI_SPI_COUNTRIES,
  isSupportedFeexpayCurrency,
  normalizeFeexpayStatus,
  verifyFeexpayWebhookSignature,
  type FeexpayCardPayinInput,
  type FeexpayPaymentResponse,
} from "../lib/feexpay";
import {
  failRejectedFeexpayDeposit,
  getFeexpayClientForDeposit,
  isFeexpayDeposit,
  makeFeexpayDepositId,
  parseFeexpayMeta,
  persistFeexpayReference,
  serializeFeexpayMeta,
  settleVerifiedFeexpayDeposit,
  updateFeexpayDepositMeta,
} from "../lib/feexpay-settlement";
import { logger } from "../lib/logger";
import { getBanffPayClient, getClapayClient, getEnabledMobileOperator, getPawaPayClient, resolveWalletGateway } from "../lib/wallet-gateway";
import { getMinDepositFcfa, getMaxBalanceFcfa } from "../lib/settings";
import { broadcastNotification } from "./notifications";
import { notificationsTable } from "@workspace/db";
import { sendDepositConfirmationEmail } from "../lib/email";
import { auditLog } from "../lib/audit";
import { creditReferralDepositCommission } from "../lib/referral-commission";

const router: IRouter = Router();
const FEEXPAY_ONLY_METHODS = new Set([
  "bank_transfer_ng",
  "pay_with_bank_ng",
  "feexpay_card",
  "feexpay_pi_spi",
]);

function safeFeexpayCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function makeFeexpayNigeriaTransferMessage(input: {
  bankName: string;
  accountName: string;
  accountNumber: string;
  amount: number;
  expiresAt: string;
}): string {
  const expiry = Number.isFinite(Date.parse(input.expiresAt))
    ? new Date(input.expiresAt).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: "Africa/Lagos" })
    : "non précisée";
  return [
    "Virement bancaire à effectuer au Nigeria :",
    `Banque : ${input.bankName}`,
    `Titulaire : ${input.accountName}`,
    `Compte : ${input.accountNumber}`,
    `Montant exact : ${input.amount.toLocaleString("en-NG")} NGN`,
    `Expiration : ${expiry}`,
    "Le solde sera crédité uniquement après confirmation du virement par FeexPay.",
  ].join("\n");
}

function serializeWalletTransaction(tx: typeof transactionsTable.$inferSelect) {
  const base = toTransaction(tx);
  if (isBanffPayDeposit(tx.externalDepositId ?? "")) return { ...base, gateway: "banffpay" };
  if (isFeexpayDeposit(tx.externalDepositId ?? "")) {
    const meta = parseFeexpayMeta(tx.gatewayMeta);
    const otpChallenge = tx.status === "pending" ? meta?.otpChallenge : undefined;
    const otpChallengeWaiting = otpChallenge?.state === "awaiting_otp";
    const otpChallengeExpired = otpChallengeWaiting &&
      !!otpChallenge?.expiresAt &&
      Date.parse(otpChallenge.expiresAt) <= Date.now();
    return {
      ...base,
      gateway: "feexpay",
      paymentMode: "API",
      ...(tx.status === "pending" && meta?.paymentUrl ? { payment_url: meta.paymentUrl } : {}),
      ...(tx.status === "pending" && meta?.message ? { message: meta.message } : {}),
      ...(otpChallenge
        ? {
            requiresCustomerOtp: otpChallengeWaiting && !otpChallengeExpired,
            customerOtpType: otpChallenge.kind,
            customerOtpState: otpChallenge.state,
            customerOtpExpiresAt: otpChallenge.expiresAt ?? null,
            customerOtpExpired: otpChallengeWaiting && otpChallengeExpired,
          }
        : { requiresCustomerOtp: false }),
      ...(tx.status === "pending" && !meta?.providerReference
        ? {
            uncertainPaymentInstruction:
              "La demande FeexPay est en cours de vérification. Ne relancez pas le paiement; attendez la confirmation ou contactez le support avec cette référence.",
          }
        : {}),
    };
  }
  if (!isClapayDeposit(tx.externalDepositId ?? "")) return base;
  const meta = parseClapayMeta(tx.gatewayMeta);
  return {
    ...base,
    ...getClapayActionFields(meta),
    ...(tx.status === "pending" && !meta?.clapaySignature
      ? {
          uncertainPaymentInstruction:
            "La confirmation Clapay est encore incertaine. Ne relancez pas le paiement; attendez le callback ou contactez le support avec cette référence.",
        }
      : {}),
  };
}

async function notifyFeexpayDepositCredit(
  outcome: { settled: boolean; transactionId?: string; userId?: string; amount?: number },
  deposit: typeof transactionsTable.$inferSelect,
  depositId: string,
): Promise<void> {
  if (!outcome.settled || !outcome.transactionId || !outcome.userId || outcome.amount === undefined) return;

  try {
    const [notification] = await db.insert(notificationsTable).values({
      userId: outcome.userId,
      title: "💰 Solde rechargé",
      body: `Votre solde a été crédité de ${outcome.amount.toLocaleString("fr-FR")} FCFA avec succès.`,
      type: "deposit",
      icon: "wallet",
      link: "/wallet",
      metadata: { amount: outcome.amount, depositId, gateway: "feexpay" },
    }).returning();
    if (notification) broadcastNotification(notification);
  } catch (error) {
    logger.warn({ depositId, error: (error as Error).message }, "[FeexPay] Notification failed after settlement");
  }

  try {
    const [userRow] = await db.select({
      email: usersTable.email,
      fullName: usersTable.fullName,
      balance: usersTable.balance,
      referredBy: usersTable.referredBy,
    }).from(usersTable).where(eq(usersTable.id, outcome.userId)).limit(1);
    const phoneMatch = deposit.description?.match(/[\+\d]{8,}/);
    if (userRow?.email) {
      await sendDepositConfirmationEmail({
        userEmail: userRow.email,
        userFullName: userRow.fullName ?? "Utilisateur",
        amount: outcome.amount,
        method: deposit.method ?? "Mobile Money",
        phoneNumber: phoneMatch?.[0] ?? null,
        transactionId: outcome.transactionId,
        depositId,
        createdAt: deposit.createdAt ? new Date(deposit.createdAt) : new Date(),
        newBalance: userRow.balance,
      });
    }
    void creditReferralDepositCommission({
      depositorId: outcome.userId,
      referredBy: userRow?.referredBy,
      depositAmount: outcome.amount,
      sourceLabel: deposit.method ?? "Mobile Money",
    });
  } catch (error) {
    logger.warn({ depositId, error: (error as Error).message }, "[FeexPay] Email/referral processing failed after settlement");
  }
}

/* ── Clapay webhook secret — derived from CLAPAY_PRIVATE_KEY ──────────────
 * Appended as ?whs=<token> to the callback URL so only Clapay (who received
 * the URL) can trigger the webhook. Verification is timing-safe.            */
function getClapayWebhookSecret(): string | null {
  const key = process.env.CLAPAY_PRIVATE_KEY?.trim();
  if (!key) return null;
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return createHash("sha256").update(`clapay-whs:${key}`).digest("hex").slice(0, 40);
}

/* ── Clapay callback URL (set in admin settings or env) ── */
async function getClapayCallbackUrl(): Promise<string> {
  let base = process.env.CLAPAY_CALLBACK_URL?.trim() || "";
  if (!base) {
    const rows = await db.select().from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, "clapay_callback_url")).limit(1);
    base = rows[0]?.value?.trim() ?? "";
  }
  if (!base) {
    const appUrl = process.env.APP_URL?.replace(/\/$/, "") ?? "https://simix.site";
    base = `${appUrl}/api/wallet/clapay/webhook`;
  }
  const secret = getClapayWebhookSecret();
  if (!secret) return base;
  const callback = new URL(base);
  callback.searchParams.set("whs", secret);
  return callback.toString();
}

/* ── Clapay return URL (user is sent here after checkout page) ── */
async function getClapayReturnUrl(): Promise<string> {
  if (process.env.CLAPAY_RETURN_URL) return process.env.CLAPAY_RETURN_URL;

  const rows = await db.select().from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, "clapay_return_url")).limit(1);
  if (rows[0]?.value?.trim()) return rows[0].value.trim();

  const appUrl = process.env.APP_URL?.replace(/\/$/, "") ?? "https://simix.site";
  return `${appUrl}/wallet`;
}

/* ────────────────────────────────────────────────────────────────
 * GET /wallet — balance
 * ──────────────────────────────────────────────────────────────── */
router.get("/wallet", requireAuth, async (req, res): Promise<void> => {
  const user = req.user!;
  res.json({ balance: user.balance, currency: "FCFA" });
});

router.get("/wallet/payment-options", requireAuth, async (req, res): Promise<void> => {
  const countryCode = typeof req.query.countryCode === "string" ? req.query.countryCode.trim().toUpperCase() : "";
  const methodSlug = typeof req.query.methodSlug === "string" ? req.query.methodSlug.trim() : "";
  if (!countryCode || !methodSlug) {
    res.status(400).json({ error: "countryCode et methodSlug sont requis" });
    return;
  }

  try {
    const [method] = await db.select().from(paymentMethodsTable)
      .where(eq(paymentMethodsTable.slug, methodSlug)).limit(1);
    const [enabledMethod] = method
      ? await db.select({ id: countryPaymentConfigsTable.id }).from(countryPaymentConfigsTable)
        .where(and(
          eq(countryPaymentConfigsTable.countryCode, countryCode),
          eq(countryPaymentConfigsTable.methodSlug, methodSlug),
          eq(countryPaymentConfigsTable.enabled, true),
        )).limit(1)
      : [];
    const operator = method && enabledMethod
      ? await getEnabledMobileOperator(methodSlug, method.name, countryCode)
      : null;
    if (!method || !enabledMethod || !operator) {
      res.status(422).json({ error: "Mode Mobile Money inconnu ou non activé pour ce pays." });
      return;
    }

    const selected = await resolveWalletGateway(countryCode, methodSlug, 0);
    if (!selected.gateway) {
      res.status(503).json({
        error: selected.unavailableReason ?? "Aucune passerelle de paiement n'est configurée pour ce mode de paiement.",
      });
      return;
    }
    if (
      methodSlug === "feexpay_pi_spi" &&
      process.env.FEEXPAY_PI_SPI_ENABLED?.trim().toLowerCase() !== "true"
    ) {
      res.status(503).json({ error: "PI SPI doit être activé par FeexPay et autorisé dans la configuration Plesk avant utilisation." });
      return;
    }
    if (
      methodSlug === "feexpay_card" &&
      process.env.FEEXPAY_CARD_ENABLED?.trim().toLowerCase() !== "true"
    ) {
      res.status(503).json({ error: "Le paiement par carte sera disponible après validation KYB de la boutique par FeexPay et activation dans Plesk." });
      return;
    }
    if (FEEXPAY_ONLY_METHODS.has(methodSlug) && selected.gateway !== "feexpay") {
      res.status(503).json({ error: "Ce mode de paiement doit passer par FeexPay et n’a pas de passerelle compatible active." });
      return;
    }
    if (selected.gateway === "feexpay" && selected.feexpayCtx) {
      const network = getFeexpayNetworkCode(countryCode, operator.slug);
      if (network === "pay_with_bank_ng") {
        const banks = await selected.feexpayCtx.client.listNigeriaPayWithBanks();
        res.json({
          gateway: "feexpay",
          requiresOtp: false,
          otpAfterInitiation: false,
          instruction: "Choisissez votre banque nigériane. FeexPay ouvrira ensuite une page sécurisée pour finaliser le paiement.",
          operatorCode: network,
          banks,
        });
        return;
      }
      if (network === "bank_transfer_ng") {
        res.json({
          gateway: "feexpay",
          requiresOtp: false,
          otpAfterInitiation: false,
          instruction: "Un compte bancaire temporaire sera créé pour ce dépôt. Faites le virement exact avant son expiration; le solde sera crédité après confirmation.",
          operatorCode: network,
          banks: [],
        });
        return;
      }
      if (network === "card") {
        res.json({
          gateway: "feexpay",
          requiresOtp: false,
          otpAfterInitiation: false,
          instruction: "Le paiement par carte ouvre une page sécurisée FeexPay. Cette option dépend de l’activation du service carte et de la validation KYC de la boutique.",
          operatorCode: network,
          banks: [],
        });
        return;
      }
      if (network === "pi_spi") {
        res.json({
          gateway: "feexpay",
          requiresOtp: false,
          otpAfterInitiation: false,
          instruction: "Une demande de paiement sera envoyée à l’application mobile money du client. Confirmez-la dans l’application pour valider le dépôt.",
          operatorCode: network,
          banks: [],
        });
        return;
      }
      const requiresOtp = !!network && feexpayRequiresOtpBeforeInitiation(network);
      const otpAfterInitiation = !!network && feexpayRequiresOtpAfterInitiation(network);
      const instruction = network === "orange_bf"
        ? "Avant le dépôt, composez #144*4*6*montant# sur votre téléphone Orange Burkina, en remplaçant « montant » par le montant exact du dépôt en FCFA, puis saisissez le code reçu."
        : otpAfterInitiation
          ? network === "bmo"
            ? "FeexPay enverra un code par SMS. Il doit être confirmé dans la minute; gardez le numéro béninois avec son 0 initial."
            : "FeexPay enverra un code par SMS après le lancement du dépôt. Vous pourrez le confirmer dans la fenêtre suivante."
          : null;
      res.json({
        gateway: "feexpay",
        requiresOtp,
        otpAfterInitiation,
        instruction,
        operatorCode: network,
      });
      return;
    }
    if (selected.gateway !== "clapay") {
      res.json({ gateway: selected.gateway, requiresOtp: false, otpAfterInitiation: false, instruction: null, operatorCode: null });
      return;
    }

    const clapayOperator = await selected.clapayCtx!.client.resolveOperator(countryCode, methodSlug);
    if (!clapayOperator) {
      res.status(422).json({ error: `Opérateur Clapay non disponible pour ${countryCode} / ${methodSlug}.` });
      return;
    }
    const operatorInstruction = clapayOperator.instruction as Record<string, unknown> | null;
    const instructionValue = operatorInstruction?.MERCHANT ?? operatorInstruction?.merchant;
    const instruction = typeof instructionValue === "string" ? instructionValue : null;
    res.json({
      gateway: "clapay",
      requiresOtp: clapayOperatorRequiresOtp(clapayOperator),
      otpAfterInitiation: false,
      instruction,
      operatorCode: clapayOperator.codeoperator,
    });
  } catch (error) {
    logger.warn({ countryCode, methodSlug, error: (error as Error).message }, "[Wallet] Payment options lookup failed");
    res.status(502).json({ error: "Impossible de charger les options de paiement. Réessayez plus tard." });
  }
});

/* ────────────────────────────────────────────────────────────────
 * POST /wallet/recharge
 *
 * DEPOSIT RULES (critical):
 *  - Mobile money + PawaPay configured → MUST use PawaPay, NEVER instant credit
 *  - Mobile money + PawaPay NOT configured → return 503 error, NEVER instant credit
 *  - Unverified/non-mobile methods → reject; crypto uses its dedicated verified route
 *
 * PawaPay v2 flow:
 *  1. Build MSISDN from phone + dial code
 *  2. Call predict-provider to get exact provider code (fallback: static map)
 *  3. Store depositId in DB BEFORE calling PawaPay (idempotency)
 *  4. Initiate deposit → ACCEPTED = wait for webhook
 *  5. REJECTED → return 422 with clear error, NO credit
 * ──────────────────────────────────────────────────────────────── */
router.post(
  "/wallet/recharge",
  requireAuth,
  async (req, res): Promise<void> => {
    const parsed = RechargeWalletBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    const user = req.user!;
    const { amount, methodSlug, phoneNumber, countryCode, dialCode } = parsed.data;

    /* ── FX conversion (multi-devise) ──
     * `amount` from the client is in LOCAL currency (e.g. 1000 KES).
     * `currencyCode` (optional) tells us which currency.
     * We convert to XOF using clientRate for balance credit
     * and track realRate profit in fx_profits. */
    const rawBody = req.body as Record<string, unknown>;
    const currencyCode: string = typeof rawBody.currencyCode === "string" ? rawBody.currencyCode.trim().toUpperCase() : "XOF";
    const isXofCurrency = currencyCode === "XOF" || currencyCode === "XAF";

    let amountXof   = amount;          // amount in FCFA credited to user
    let localAmount = amount;          // amount in local currency sent to gateway
    let fxMeta: { realRate: number; clientRate: number; profitXof: number } | null = null;

    if (!isXofCurrency) {
      if (!countryCode) {
        res.status(400).json({ error: "Code pays requis pour convertir la devise du dépôt." });
        return;
      }
      const [currRow] = await db
        .select()
        .from(currenciesTable)
        .where(and(
          eq(currenciesTable.countryCode, countryCode.toUpperCase()),
          eq(currenciesTable.currencyCode, currencyCode),
          eq(currenciesTable.active, true),
        ))
        .limit(1);

      if (!currRow) {
        res.status(422).json({ error: `La devise ${currencyCode} n'est pas activée pour ${countryCode.toUpperCase()}.` });
        return;
      }
      const clientRate = Number(currRow.clientRate);
      const realRate   = Number(currRow.realRate);
      if (!Number.isFinite(clientRate) || clientRate <= 0 || !Number.isFinite(realRate) || realRate <= 0) {
        res.status(503).json({ error: "Les taux de conversion de cette devise ne sont pas disponibles." });
        return;
      }
      localAmount      = amount;
      amountXof        = Math.floor(amount * clientRate);
      fxMeta           = { realRate, clientRate, profitXof: Math.floor(amount * (clientRate - realRate)) };
    }

    /* ── Amount limits (always checked in XOF) ── */
    const minDeposit = await getMinDepositFcfa();
    if (amountXof < minDeposit) {
      const minLocal = isXofCurrency ? minDeposit : Math.ceil(minDeposit / (fxMeta?.clientRate ?? 1));
      res.status(400).json({ error: `Le montant minimum de recharge est ${minLocal.toLocaleString("fr-FR")} ${currencyCode}.` });
      return;
    }

    const maxBalance = await getMaxBalanceFcfa();
    if (user.balance + amountXof > maxBalance) {
      res.status(400).json({ error: `Ce rechargement dépasserait le solde maximum autorisé (${maxBalance} FCFA).` });
      return;
    }

    /* ── Payment method lookup ── */
    const [method] = await db
      .select()
      .from(paymentMethodsTable)
      .where(eq(paymentMethodsTable.slug, methodSlug))
      .limit(1);
    if (!method) {
      res.status(400).json({ error: "Mode de paiement inconnu." });
      return;
    }
    if (!countryCode) {
      res.status(400).json({ error: "Code pays requis pour une recharge vérifiée." });
      return;
    }

    const [enabledMethod] = await db.select({ id: countryPaymentConfigsTable.id })
      .from(countryPaymentConfigsTable)
      .where(and(
        eq(countryPaymentConfigsTable.countryCode, countryCode.toUpperCase()),
        eq(countryPaymentConfigsTable.methodSlug, methodSlug),
        eq(countryPaymentConfigsTable.enabled, true),
      ))
      .limit(1);
    if (!enabledMethod) {
      res.status(422).json({ error: "Ce mode de paiement n'est pas activé pour ce pays." });
      return;
    }

    const mobileOperator = await getEnabledMobileOperator(methodSlug, method.name, countryCode);
    if (!mobileOperator) {
      res.status(422).json({
        error: "Ce mode de paiement ne dispose pas d'un flux Mobile Money vérifié. Utilisez le dépôt crypto dédié ou contactez le support.",
      });
      return;
    }

    const phoneDisplay = phoneNumber ? ` — ${dialCode ?? ""}${phoneNumber}` : "";
    const description = `Recharge via ${method.name}${phoneDisplay}`;

    /* ════════════════════════════════════════════════════════════
     * MOBILE MONEY PATH — Gateway-aware (PawaPay v2 / Clapay)
     * Account is NEVER credited here; only webhook/poll does it.
     *
     * ROUTING PRIORITY:
     *  1. Dynamic routing via payment_routes table (admin-configurable)
     *  2. Legacy fallback via system_settings.mobile_money_gateway
     * ════════════════════════════════════════════════════════════ */
    if (mobileOperator) {
      const networkIsPhoneFree = methodSlug === "bank_transfer_ng" || methodSlug === "pay_with_bank_ng";
      if ((!phoneNumber && !networkIsPhoneFree) || !countryCode) {
        res.status(400).json({ error: "Numéro de téléphone et code pays requis pour le Mobile Money." });
        return;
      }

      /* ── Check country is enabled for deposits ── */
      const [depositCountry] = await db
        .select({ enabled: countriesTable.enabled })
        .from(countriesTable)
        .where(eq(countriesTable.code, countryCode.toUpperCase()))
        .limit(1);
      if (!depositCountry || depositCountry.enabled === false) {
        res.status(400).json({ error: "Les dépôts ne sont pas disponibles pour ce pays pour le moment." });
        return;
      }

      const {
        gateway: activeGateway,
        pawaPayCtx,
        clapayCtx,
        banffPayCtx,
        feexpayCtx,
        gatewayConfigId,
        routingSource,
        unavailableReason,
      } =
        await resolveWalletGateway(countryCode, methodSlug, amountXof);

      if (!activeGateway) {
        logger.error({ methodSlug, routingSource }, "[Payment] No gateway configured — cannot process mobile money");
        res.status(503).json({
          error: unavailableReason ?? "Le paiement Mobile Money est temporairement indisponible. Contactez le support.",
        });
        return;
      }
      if (
        methodSlug === "feexpay_pi_spi" &&
        process.env.FEEXPAY_PI_SPI_ENABLED?.trim().toLowerCase() !== "true"
      ) {
        res.status(503).json({ error: "PI SPI doit être activé par FeexPay et autorisé dans la configuration Plesk avant utilisation." });
        return;
      }
      if (
        methodSlug === "feexpay_card" &&
        process.env.FEEXPAY_CARD_ENABLED?.trim().toLowerCase() !== "true"
      ) {
        res.status(503).json({ error: "Le paiement par carte sera disponible après validation KYB de la boutique par FeexPay et activation dans Plesk." });
        return;
      }
      if (FEEXPAY_ONLY_METHODS.has(methodSlug) && activeGateway !== "feexpay") {
        res.status(503).json({ error: "Ce mode de paiement doit passer par FeexPay et n’a pas de passerelle compatible active." });
        return;
      }
      const phoneForGateway = phoneNumber ?? "";
      if (activeGateway !== "feexpay" && !phoneForGateway) {
        res.status(400).json({ error: "Ce moyen de paiement exige un numéro de téléphone." });
        return;
      }

      /* ── PawaPay v2 path ── */
      if (activeGateway === "pawapay") {
        const { client } = pawaPayCtx!;
        const currency = COUNTRY_CURRENCY[countryCode.toUpperCase()] ?? "XOF";
        const msisdn = buildMSISDN(phoneForGateway, dialCode);

        let provider: string | null = null;
        try {
          const predicted = await client.predictProvider(msisdn);
          if (predicted?.provider) {
            provider = predicted.provider;
            logger.info({ msisdn, provider }, "[PawaPay] Provider predicted via API");
          }
        } catch (e) {
          logger.warn({ error: (e as Error).message }, "[PawaPay] predict-provider failed, using static map");
        }

        if (!provider) {
          provider = getProviderForCountry(countryCode, methodSlug);
          if (provider) logger.info({ msisdn, provider, fallback: true }, "[PawaPay] Using static provider mapping");
        }

        if (!provider) {
          res.status(422).json({
            error: `Opérateur Mobile Money non supporté pour ce pays (${countryCode}). Essayez un autre mode de paiement.`,
          });
          return;
        }

        const depositId = generateDepositId();

        const pendingTx = await createPendingDepositWithFx({
          userId: user.id, type: "recharge", amount: amountXof, status: "pending",
          method: method?.name ?? methodSlug, description, externalDepositId: depositId,
          gatewayMeta: makePawaPayGatewayMeta({
            amount: localAmount,
            currency,
            provider,
            phoneNumber: msisdn,
            countryCode,
            gatewayConfigId,
          }),
        }, fxMeta && !isXofCurrency ? {
          currency: currencyCode,
          localAmount: String(localAmount),
          realRate: String(fxMeta.realRate),
          clientRate: String(fxMeta.clientRate),
          amountXof: String(amountXof),
          profitXof: String(fxMeta.profitXof),
          status: "pending",
        } : undefined);

        auditLog({ userId: user.id, userName: user.fullName, action: "deposit_initiated", entity: "transaction", entityId: pendingTx.id, ip: req.ip ?? "unknown", userAgent: req.headers["user-agent"] ?? "", severity: "info", description: `Recharge ${amountXof} FCFA via PawaPay (${methodSlug})` });

        let depositRes;
        try {
          depositRes = await client.initiateDeposit({
            depositId,
            amount: String(localAmount),   /* local currency amount sent to gateway */
            currency,
            payer: { type: "MMO", accountDetails: { phoneNumber: msisdn, provider } },
            customerMessage: "Simix recharge",
            metadata: [{ userId: user.id }, { methodSlug }],
          });
        } catch (e) {
          const errMsg = (e as Error).message ?? "Erreur inconnue";
          logger.error({ error: errMsg, depositId, userId: user.id }, "[PawaPay] Deposit request failed");

          /* Only explicit client-side rejection proves initiation did not happen.
           * 5xx, timeouts and network failures are ambiguous: retain this ID and
           * let authoritative status polling reconcile it; never retry initiation. */
          const pawaStatus = Number(errMsg.match(/^PawaPay\s+(\d{3})/)?.[1]);
          const nodeStatus = Number((e as NodeJS.ErrnoException).code?.match(/^[45]\d\d$/)?.[0]);
          const isDefinitiveClientRejection =
            (Number.isFinite(pawaStatus) && pawaStatus >= 400 && pawaStatus < 500 && ![408, 425, 429].includes(pawaStatus)) ||
            (Number.isFinite(nodeStatus) && nodeStatus >= 400 && nodeStatus < 500 && ![408, 425, 429].includes(nodeStatus));
          if (isDefinitiveClientRejection) {
            await failPawaPayDeposit(depositId);
            res.status(422).json({ error: `Dépôt refusé par l'opérateur. ${errMsg}` });
          } else {
            res.status(502).json({
              error: "Erreur de communication avec l'opérateur. Votre dépôt est en attente de confirmation — vérifiez l'historique.",
              depositId, pending: true,
            });
          }
          return;
        }

        if (depositRes.status === "ACCEPTED") {
          logger.info({ depositId, userId: user.id, amount, provider, msisdn }, "[PawaPay] Deposit ACCEPTED");
          res.json({
            ...toTransaction(pendingTx!), pending: true, depositId, provider,
            message: `Confirmez le paiement sur votre téléphone (${method?.name ?? methodSlug}). Votre solde sera crédité automatiquement.`,
          });
          return;
        }

        if (depositRes.status === "DUPLICATE_IGNORED") {
          logger.warn({ depositId }, "[PawaPay] Duplicate deposit ID");
          res.json({ ...toTransaction(pendingTx!), pending: true, depositId, message: "Ce dépôt est déjà en cours de traitement." });
          return;
        }

        if (depositRes.status === "REJECTED") {
          await failPawaPayDeposit(depositId);
          const reason = depositRes.failureReason?.failureMessage ?? depositRes.failureReason?.failureCode ?? "Rejeté par l'opérateur";
          logger.warn({ depositRes, provider, msisdn, depositId }, "[PawaPay] Deposit REJECTED");
          res.status(422).json({ error: `Dépôt refusé : ${reason}. Vérifiez votre numéro et réessayez.` });
          return;
        }

        res.status(502).json({
          error: "Réponse d'initiation incertaine. Le dépôt reste en attente; ne le soumettez pas à nouveau avant de vérifier l'historique.",
          depositId,
          pending: true,
        });
        return;
      }

      /* ── Clapay path ── */
      if (activeGateway === "clapay") {
        const { client } = clapayCtx!;
        if (!isValidClapayLocalAmount(localAmount)) {
          res.status(422).json({
            error: "Clapay accepte uniquement les montants entiers dans la devise locale. Modifiez le montant avant de réessayer.",
            code: "CLAPAY_INTEGER_AMOUNT_REQUIRED",
          });
          return;
        }

        /* Resolve an active operator from the current API catalogue. */
        const clapayT0 = Date.now();
        let operator;
        try {
          operator = await client.resolveOperator(countryCode.toUpperCase(), methodSlug);
        } catch (e) {
          logger.warn({ countryCode, methodSlug, error: (e as Error).message }, "[Clapay] Operator catalogue request failed");
          res.status(502).json({ error: "Impossible de charger les opérateurs Clapay. Réessayez plus tard." });
          return;
        }
        if (!operator) {
          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment", status: "error",
            errorMessage: `Opérateur Clapay introuvable pour ${countryCode} / ${methodSlug}`,
            metadata: { gateway: "clapay", country: countryCode, methodSlug, amountXof },
          }).catch(() => {});
          res.status(422).json({
            error: `Opérateur Mobile Money non supporté via Clapay pour ce pays (${countryCode}). Essayez un autre mode de paiement.`,
          });
          return;
        }
        const operatorCode = operator.codeoperator;
        const operatorOtp = typeof (req.body as Record<string, unknown>).operatorOtp === "string"
          ? String((req.body as Record<string, unknown>).operatorOtp).trim()
          : "";
        const requiresOtp = clapayOperatorRequiresOtp(operator);
        if (requiresOtp && !operatorOtp) {
          res.status(400).json({ error: "Le code OTP opérateur est requis pour ce mode de paiement.", requiresOtp: true });
          return;
        }

        logger.info({ country: countryCode, methodSlug, operatorCode }, "[Clapay] Resolved operator code");

        /* Generate our tracking UUID (sent to Clapay as transaction_id, echoed back in webhook) */
        const trackingId = generateDepositId(); /* UUID v4 */
        const externalDepositId = makeClapayDepositId(trackingId);
        const localCurrency = currencyCode.toUpperCase();
        const clapayAmount = localAmount;
        const initialMeta = serializeClapayMeta({
          clapayCurrency: localCurrency,
          clapayCountry: countryCode.toUpperCase(),
          localAmount: clapayAmount,
          operatorCode,
          trackingId,
          method: "MERCHANT",
          initiatedAt: new Date().toISOString(),
          gatewayConfigId,
        });

        /* Create pending transaction BEFORE calling Clapay — idempotency */
        const pendingTx = await createPendingDepositWithFx({
          userId: user.id, type: "recharge", amount: amountXof, status: "pending",
          method: method?.name ?? methodSlug, description, externalDepositId, gatewayMeta: initialMeta,
        }, fxMeta && !isXofCurrency ? {
          currency: currencyCode,
          localAmount: String(localAmount),
          realRate: String(fxMeta.realRate),
          clientRate: String(fxMeta.clientRate),
          amountXof: String(amountXof),
          profitXof: String(fxMeta.profitXof),
          status: "pending",
        } : undefined);

        auditLog({ userId: user.id, userName: user.fullName, action: "deposit_initiated", entity: "transaction", entityId: pendingTx.id, ip: req.ip ?? "unknown", userAgent: req.headers["user-agent"] ?? "", severity: "info", description: `Recharge ${amountXof} FCFA via Clapay (${methodSlug})` });

        const [callbackUrl, returnUrl] = await Promise.all([getClapayCallbackUrl(), getClapayReturnUrl()]);

        let clapayRes;
        try {
          clapayRes = await client.initiatePayment({
            transaction_id: trackingId,
            additional_infos: {
              customer_phone: formatClapayPhone(phoneForGateway, dialCode, countryCode),
              customer_firstname: user.fullName?.split(" ")[0] ?? undefined,
              customer_lastname: user.fullName?.split(" ").slice(1).join(" ") ?? undefined,
              customer_email: user.email ?? undefined,
            },
            amount: clapayAmount,   /* local currency amount sent to Clapay */
            callback_url: callbackUrl,
            return_url: returnUrl,
            country_code: countryCode.toUpperCase(),
            operators_code: [operatorCode],
            method: "MERCHANT",
            tunnel: "API",
            ...(requiresOtp ? { operator_otp: operatorOtp } : {}),
          });
        } catch (e) {
          const errMsg = (e as Error).message ?? "Erreur inconnue";
          logger.error({ error: errMsg, trackingId, userId: user.id }, "[Clapay] Payment initiation failed");

          /* Log failed attempt */
          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment", status: "error",
            transactionId: externalDepositId,
            responseTimeMs: Date.now() - clapayT0,
            errorMessage: errMsg,
            metadata: {
              gateway: "clapay",
              country: countryCode,
              methodSlug,
              operatorCode,
              amountLocal: localAmount,
              amountXof,
              phone: `${dialCode ?? ""}${phoneNumber}`,
              trackingId,
              routingSource,
            },
          }).catch(() => {});

          const statusCode = Number((e as NodeJS.ErrnoException).code);
          const explicitClientRejection = statusCode >= 400 && statusCode < 500 &&
            ![408, 425, 429].includes(statusCode);
          if (explicitClientRejection) {
            await failClapayDeposit(externalDepositId);
            const userMsg = errMsg.replace(/^Clapay\s+\d+:\s*/, "");
            res.status(422).json({ error: `Paiement refusé par l'opérateur : ${userMsg}` });
          } else {
            res.status(502).json({
              error: "Erreur de communication avec l'opérateur. Votre dépôt est en attente de confirmation — vérifiez l'historique.",
              depositId: externalDepositId, pending: true,
            });
          }
          return;
        }

        const initStatus = String(clapayRes.status_payment ?? "").toUpperCase();
        if (normalizeClapayStatus(initStatus) === "failed" || clapayRes.observation_error) {
          await failClapayDeposit(externalDepositId);
          const refusal = clapayRes.observation_error || clapayRes.message || `Paiement refusé (${initStatus}).`;
          res.status(422).json({ error: refusal });
          return;
        }
        const knownSuccessfulInit = CLAPAY_TERMINAL_SUCCESS.has(initStatus);
        const ambiguousInitStatus = initStatus !== "INITIATED" && !knownSuccessfulInit;

        if (!clapayRes.signature) {
          logger.error({ trackingId, userId: user.id }, "[Clapay] Init response missing a payment signature; leaving deposit pending");
          res.status(502).json({
            error: "Réponse Clapay incomplète. Votre dépôt reste incertain; ne relancez pas le paiement. Attendez le callback ou contactez le support avec cette référence.",
            depositId: externalDepositId,
            pending: true,
            uncertainPayment: true,
          });
          return;
        }

        logger.info(
          { trackingId, userId: user.id, amount: clapayAmount, amountXof, operatorCode, status: initStatus },
          "[Clapay] Payment initiated",
        );

        /* Log successful initiation */
        await db.insert(paymentRouteLogsTable).values({
          eventType: "payment", status: "success",
          transactionId: externalDepositId,
          responseTimeMs: Date.now() - clapayT0,
          metadata: {
            gateway: "clapay",
            country: countryCode,
            methodSlug,
            operatorCode,
            amountLocal: clapayAmount,
            amountXof,
            trackingId,
            status: initStatus,
            currency: localCurrency,
            routingSource,
          },
        }).catch(() => {});

        const message = clapayRes.message
          ?? (clapayRes.payment_otp
            ? `Saisissez le code ${clapayRes.payment_otp} dans votre application mobile money pour confirmer le paiement.`
            : `Confirmez le paiement sur votre téléphone (${method?.name ?? methodSlug}). Votre solde sera crédité après vérification.`);
        const persistedMeta = await persistClapayDepositMeta(externalDepositId, {
          clapaySignature: clapayRes.signature,
          operatorPaymentUrl: getClapayOperatorPaymentUrl(clapayRes),
          paymentOtp: clapayRes.payment_otp ?? null,
          message,
        });
        if (!persistedMeta) {
          const [latest] = await db.select().from(transactionsTable)
            .where(eq(transactionsTable.id, pendingTx!.id)).limit(1);
          if (latest && latest.status !== "pending") {
            res.json(serializeWalletTransaction(latest));
          } else {
            res.status(502).json({
              error: "La réponse Clapay ne correspond pas à la signature déjà associée. Le dépôt reste en attente de vérification.",
              depositId: externalDepositId,
              pending: true,
            });
          }
          return;
        }

        if (ambiguousInitStatus) {
          res.status(502).json({
            error: "Clapay a renvoyé un statut d'initialisation inconnu. Le dépôt reste en attente de vérification.",
            depositId: externalDepositId,
            pending: true,
          });
          return;
        }

        res.json({
          ...toTransaction(pendingTx!),
          pending: true,
          depositId: externalDepositId,
          gateway: "clapay",
          paymentMode: "API",
          payment_url: null,
          operatorPaymentUrl: persistedMeta.operatorPaymentUrl ?? null,
          paymentOtp: persistedMeta.paymentOtp ?? null,
          message: persistedMeta.message ?? message,
        });
        return;
      }

      /* ── BanffPay collection path ── */
      if (activeGateway === "banffpay") {
        const { client } = banffPayCtx!;
        if (!gatewayConfigId) {
          res.status(503).json({ error: "La configuration BanffPay sélectionnée est introuvable." });
          return;
        }
        if (!isValidBanffPayLocalAmount(localAmount)) {
          res.status(422).json({ error: "BanffPay accepte uniquement des montants entiers dans la devise locale." });
          return;
        }

        let collection;
        let msisdn: string;
        try {
          collection = resolveBanffPayCollectionConfig(countryCode, mobileOperator.slug);
          if (collection.currencyCode !== currencyCode.toUpperCase()) {
            throw new BanffPayCollectionConfigError(
              `BanffPay attend ${collection.currencyCode} pour ${countryCode}, mais le dépôt utilise ${currencyCode.toUpperCase()}.`,
            );
          }
          msisdn = formatBanffPayMsisdn(phoneForGateway, dialCode ?? "");
        } catch (error) {
          const message = error instanceof BanffPayCollectionConfigError
            ? error.message
            : "La configuration BanffPay de ce pays/opérateur est invalide.";
          res.status(422).json({ error: message });
          return;
        }

        const merchantTransactionId = generateDepositId();
        const externalDepositId = makeBanffPayDepositId(merchantTransactionId);
        const metadata = {
          gatewayConfigId,
          merchantTransactionId,
          countryCode: collection.countryCode,
          currencyCode: collection.currencyCode,
          amountLocal: localAmount,
          paymentCode: collection.paymentCode,
          ...(collection.paymentProvider ? { paymentProvider: collection.paymentProvider } : {}),
        };

        /* Persist pending transaction before calling BanffPay; uncertain network results
           must be reconciled by the same unique merchantTransactionID, never re-submitted. */
        const pendingTx = await createPendingDepositWithFx({
          userId: user.id,
          type: "recharge",
          amount: amountXof,
          status: "pending",
          method: method?.name ?? methodSlug,
          description,
          externalDepositId,
          gatewayMeta: serializeBanffPayMeta(metadata),
        }, fxMeta && !isXofCurrency ? {
          currency: currencyCode,
          localAmount: String(localAmount),
          realRate: String(fxMeta.realRate),
          clientRate: String(fxMeta.clientRate),
          amountXof: String(amountXof),
          profitXof: String(fxMeta.profitXof),
          status: "pending",
        } : undefined);

        const requestStartedAt = Date.now();
        auditLog({
          userId: user.id,
          userName: user.fullName,
          action: "deposit_initiated",
          entity: "transaction",
          entityId: pendingTx.id,
          ip: req.ip ?? "unknown",
          userAgent: req.headers["user-agent"] ?? "",
          severity: "info",
          description: `Recharge ${amountXof} FCFA via BanffPay (${methodSlug})`,
        });

        try {
          const initiated = await client.initiateCharge({
            merchantTransactionID: merchantTransactionId,
            requestOrigin: process.env.BANFFPAY_REQUEST_ORIGIN?.trim() || "Simix",
            msisdn,
            countryCode: collection.countryCode,
            currencyCode: collection.currencyCode,
            paymentCode: collection.paymentCode,
            ...(collection.paymentProvider ? { paymentProvider: collection.paymentProvider } : {}),
            amount: String(localAmount),
            requestType: "Async",
            description: `Recharge Simix ${method?.name ?? methodSlug}`,
            ...(collection.extraData ? { extraData: collection.extraData } : {}),
          });

          const result = initiated.results?.[0];
          if (
            result?.merchantTransactionID &&
            result.merchantTransactionID !== merchantTransactionId
          ) {
            logger.error(
              { transactionId: pendingTx.id },
              "[BanffPay] Initiation returned a different merchant transaction ID; deposit left pending",
            );
            res.status(502).json({
              error: "BanffPay a renvoyé une référence différente. Le dépôt reste en attente de vérification; ne relancez pas le paiement.",
              depositId: externalDepositId,
              pending: true,
            });
            return;
          }

          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment",
            status: "success",
            gatewayId: gatewayConfigId,
            transactionId: externalDepositId,
            responseTimeMs: Date.now() - requestStartedAt,
            metadata: {
              gateway: "banffpay",
              country: collection.countryCode,
              methodSlug,
              paymentCode: collection.paymentCode,
              currency: collection.currencyCode,
              localAmount,
              amountXof,
              status: result?.statusCode ?? "UNKNOWN",
              routingSource,
            },
          }).catch(() => {});

          res.json({
            ...toTransaction(pendingTx),
            pending: true,
            depositId: externalDepositId,
            gateway: "banffpay",
            paymentMode: "API",
            payment_url: null,
            operatorPaymentUrl: null,
            paymentOtp: null,
            message: "Confirmez la demande sur votre téléphone. Votre solde sera crédité après confirmation BanffPay.",
          });
          return;
        } catch (error) {
          const err = error as Error & { statusCode?: number };
          const statusCode = Number(err.statusCode);
          const definitiveClientRejection = statusCode >= 400 && statusCode < 500 &&
            ![408, 409, 425, 429].includes(statusCode);
          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment",
            status: definitiveClientRejection ? "error" : "timeout",
            gatewayId: gatewayConfigId,
            transactionId: externalDepositId,
            responseTimeMs: Date.now() - requestStartedAt,
            errorMessage: err.message,
            metadata: {
              gateway: "banffpay",
              country: collection.countryCode,
              methodSlug,
              paymentCode: collection.paymentCode,
              currency: collection.currencyCode,
              amountXof,
              routingSource,
            },
          }).catch(() => {});

          if (definitiveClientRejection) {
            await failRejectedBanffPayDeposit(externalDepositId);
            res.status(422).json({
              error: "BanffPay a refusé la demande de paiement. Vérifiez le numéro et réessayez.",
            });
          } else {
            logger.warn(
              { transactionId: pendingTx.id, statusCode: Number.isFinite(statusCode) ? statusCode : undefined },
              "[BanffPay] Initiation outcome is uncertain; deposit remains pending",
            );
            res.status(502).json({
              error: "La réponse BanffPay est incertaine. Le dépôt reste en attente de vérification; ne relancez pas le paiement.",
              depositId: externalDepositId,
              pending: true,
            });
          }
          return;
        }
      }

      /* ── FeexPay direct mobile-money path ── */
      if (activeGateway === "feexpay") {
        const { client, network } = feexpayCtx!;
        if (!gatewayConfigId) {
          res.status(503).json({ error: "La configuration FeexPay sélectionnée est introuvable." });
          return;
        }
        const expectedNetwork = getFeexpayNetworkCode(countryCode, mobileOperator.slug);
        if (!expectedNetwork || expectedNetwork !== network) {
          res.status(422).json({
            error: `FeexPay ne prend pas en charge l'opérateur ${mobileOperator.slug} pour ${countryCode}.`,
          });
          return;
        }
        const localCurrency = currencyCode.toUpperCase();
        const isNigeriaBankNetwork = network === "bank_transfer_ng" || network === "pay_with_bank_ng";
        const isCardNetwork = network === "card";
        const isPiSpiNetwork = network === "pi_spi";
        if (
          !isSupportedFeexpayCurrency(localCurrency) ||
          (isNigeriaBankNetwork && localCurrency !== "NGN") ||
          ((isCardNetwork || isPiSpiNetwork) && localCurrency !== "XOF") ||
          !Number.isSafeInteger(localAmount) ||
          localAmount < 100
        ) {
          res.status(422).json({
            error: isNigeriaBankNetwork
              ? "Les dépôts bancaires nigérians FeexPay exigent un montant entier en NGN."
              : isPiSpiNetwork
                ? "PI SPI FeexPay exige un montant entier d’au moins 100 XOF."
              : "FeexPay accepte uniquement des montants entiers valides dans la devise du pays.",
          });
          return;
        }
        if (isPiSpiNetwork && !FEEXPAY_PI_SPI_COUNTRIES.includes(countryCode.toUpperCase() as typeof FEEXPAY_PI_SPI_COUNTRIES[number])) {
          res.status(422).json({ error: "PI SPI FeexPay est disponible uniquement dans la zone UEMOA." });
          return;
        }
        const msisdn = phoneNumber ? buildMSISDN(phoneNumber, dialCode).replace(/\D/g, "") : "";
        if (!isNigeriaBankNetwork && (msisdn.length < 8 || msisdn.length > 15)) {
          res.status(422).json({ error: "Le numéro de téléphone n'est pas valide pour FeexPay." });
          return;
        }
        const localPhone = phoneNumber?.replace(/\D/g, "") ?? "";
        const providerPhone = isNigeriaBankNetwork ? "" : network === "bmo" ? localPhone : msisdn;
        if (network === "bmo" && (!/^0\d{9}$/.test(localPhone))) {
          res.status(422).json({
            error: "Pour B-MO, saisissez le numéro local béninois à 10 chiffres en conservant le 0 initial.",
          });
          return;
        }
        const rawRechargeBody = req.body as Record<string, unknown>;
        const bankCode = typeof rawRechargeBody.bankCode === "string" ? rawRechargeBody.bankCode.trim() : "";
        let selectedBank: { code: string; name: string } | null = null;
        if (network === "pay_with_bank_ng") {
          try {
            selectedBank = (await client.listNigeriaPayWithBanks()).find(bank => bank.code === bankCode) ?? null;
          } catch (error) {
            logger.warn({ error: (error as Error).message }, "[FeexPay] Could not load Nigerian banks");
            res.status(502).json({ error: "Impossible de charger les banques disponibles. Réessayez." });
            return;
          }
          if (!selectedBank) {
            res.status(422).json({ error: "Choisissez une banque proposée par FeexPay." });
            return;
          }
        }
        const cardFields = {
          firstName: typeof rawRechargeBody.firstName === "string" ? rawRechargeBody.firstName.trim() : "",
          lastName: typeof rawRechargeBody.lastName === "string" ? rawRechargeBody.lastName.trim() : "",
          email: typeof rawRechargeBody.email === "string" ? rawRechargeBody.email.trim() : "",
          city: typeof rawRechargeBody.city === "string" ? rawRechargeBody.city.trim() : "",
          zip: typeof rawRechargeBody.zip === "string" ? rawRechargeBody.zip.trim() : "",
        };
        if (isCardNetwork) {
          if (
            cardFields.firstName.length < 1 || cardFields.firstName.length > 80 ||
            cardFields.lastName.length < 1 || cardFields.lastName.length > 80 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cardFields.email) ||
            cardFields.city.length < 1 || cardFields.city.length > 100 ||
            cardFields.zip.length < 1 || cardFields.zip.length > 20
          ) {
            res.status(422).json({ error: "Renseignez le prénom, le nom, un e-mail valide, la ville et le code postal pour le paiement par carte." });
            return;
          }
        }
        if (isPiSpiNetwork && (
          cardFields.firstName.length < 1 || cardFields.firstName.length > 80 ||
          cardFields.lastName.length < 1 || cardFields.lastName.length > 80
        )) {
          res.status(422).json({ error: "Renseignez le prénom et le nom du payeur pour PI SPI." });
          return;
        }
        const operatorOtp = typeof (req.body as Record<string, unknown>).operatorOtp === "string"
          ? String((req.body as Record<string, unknown>).operatorOtp).trim()
          : "";
        const otpBeforeInitiation = feexpayRequiresOtpBeforeInitiation(network);
        if (otpBeforeInitiation && !/^\d{4,10}$/.test(operatorOtp)) {
          res.status(400).json({
            error: "Le code OTP Orange Burkina est requis. Générez-le depuis votre téléphone avant de continuer.",
            requiresOtp: true,
          });
          return;
        }

        const trackingId = generateDepositId();
        const externalDepositId = makeFeexpayDepositId(trackingId);
        const otpChallengeKind = getFeexpayOtpChallengeKind(network);
        const initialMeta = serializeFeexpayMeta({
          gatewayConfigId,
          network,
          countryCode: countryCode.toUpperCase(),
          currencyCode: localCurrency,
          amountLocal: localAmount,
          phoneNumber: providerPhone,
          idempotencyKey: trackingId,
          ...(otpChallengeKind
            ? {
                otpChallenge: {
                  kind: otpChallengeKind,
                  state: "initiating" as const,
                  ...(otpChallengeKind === "bmo"
                    ? { expiresAt: new Date(Date.now() + 60_000).toISOString() }
                    : {}),
                },
              }
            : {}),
        });
        const pendingTx = await createPendingDepositWithFx({
          userId: user.id,
          type: "recharge",
          amount: amountXof,
          status: "pending",
          method: method?.name ?? methodSlug,
          description,
          externalDepositId,
          gatewayMeta: initialMeta,
        }, fxMeta && !isXofCurrency ? {
          currency: currencyCode,
          localAmount: String(localAmount),
          realRate: String(fxMeta.realRate),
          clientRate: String(fxMeta.clientRate),
          amountXof: String(amountXof),
          profitXof: String(fxMeta.profitXof),
          status: "pending",
        } : undefined);

        auditLog({
          userId: user.id,
          userName: user.fullName,
          action: "deposit_initiated",
          entity: "transaction",
          entityId: pendingTx.id,
          ip: req.ip ?? "unknown",
          userAgent: req.headers["user-agent"] ?? "",
          severity: "info",
          description: `Recharge ${amountXof} FCFA via FeexPay (${methodSlug})`,
        });

        const requestStartedAt = Date.now();
        try {
          const callbackInfo = {
            simix_deposit_id: externalDepositId,
            simix_transaction_id: pendingTx.id,
          };
          let initiated: FeexpayPaymentResponse;
          if (network === "bank_transfer_ng") {
            initiated = await client.initiateNigeriaBankTransfer({
              amount: localAmount,
              email: user.email ?? undefined,
              description: `Recharge Simix ${method?.name ?? methodSlug}`,
              callbackInfo,
              idempotencyKey: trackingId,
            });
          } else if (network === "pay_with_bank_ng") {
            initiated = await client.initiateNigeriaPayWithBank({
              amount: localAmount,
              bankCode: selectedBank!.code,
              email: user.email ?? undefined,
              description: `Recharge Simix ${method?.name ?? methodSlug}`,
              callbackInfo,
              idempotencyKey: trackingId,
            });
          } else if (isCardNetwork) {
            const cardInput: FeexpayCardPayinInput = {
              amount: localAmount,
              currency: localCurrency,
              firstName: cardFields.firstName,
              lastName: cardFields.lastName,
              email: cardFields.email,
              phoneNumber: providerPhone,
              city: cardFields.city,
              zip: cardFields.zip,
              countryCode: countryCode.toUpperCase(),
              description: `Recharge Simix ${method?.name ?? methodSlug}`,
              callbackInfo: trackingId,
            };
            initiated = await client.initiateCardPayin(cardInput);
          } else if (isPiSpiNetwork) {
            const appUrl = (process.env.APP_URL?.trim() || "https://simix.site").replace(/\/+$/, "");
            const callbackUrl = new URL("/api/wallet/feexpay/webhook", appUrl).toString();
            initiated = await client.initiatePiSpiPayin({
              amount: localAmount,
              phoneNumber: Number(providerPhone),
              firstName: cardFields.firstName,
              lastName: cardFields.lastName,
              callbackUrl,
              callbackInfo: trackingId,
            });
          } else {
            initiated = await client.initiatePayin({
              network,
              amount: localAmount,
              phoneNumber: providerPhone,
              firstName: user.fullName?.trim().split(/\s+/)[0],
              lastName: user.fullName?.trim().split(/\s+/).slice(1).join(" "),
              email: user.email ?? undefined,
              ...(otpBeforeInitiation ? { otp: operatorOtp, motif: "Simix" } : {}),
              description: `Recharge Simix ${method?.name ?? methodSlug}`,
              callbackInfo,
              idempotencyKey: trackingId,
            });
          }

          if (!initiated.reference || !/^[A-Za-z0-9_-]{1,160}$/.test(initiated.reference)) {
            if (otpChallengeKind) {
              await updateFeexpayDepositMeta(externalDepositId, current => ({
                ...current,
                otpChallenge: current.otpChallenge
                  ? { ...current.otpChallenge, state: "uncertain" }
                  : undefined,
              }));
            }
            await db.insert(paymentRouteLogsTable).values({
              eventType: "payment",
              status: "timeout",
              gatewayId: gatewayConfigId,
              transactionId: externalDepositId,
              responseTimeMs: Date.now() - requestStartedAt,
              metadata: { gateway: "feexpay", country: countryCode, network, methodSlug, amountLocal: localAmount, amountXof, routingSource },
            }).catch(() => {});
            res.status(502).json({
              error: "FeexPay n'a pas renvoyé de référence exploitable. Le dépôt reste en attente de vérification; ne relancez pas le paiement.",
              depositId: externalDepositId,
              pending: true,
            });
            return;
          }

          const paymentUrl = safeFeexpayCheckoutUrl(initiated.payment_url ?? initiated.url);
          const expectedTransferAmount = Number(initiated.amount_expected ?? localAmount);
          const providerAccount = initiated.bank_account;
          const accountName = typeof providerAccount?.account_name === "string"
            ? providerAccount.account_name.replace(/[\r\n]/g, " ").trim().slice(0, 120)
            : "";
          const accountNumber = typeof providerAccount?.account_number === "string"
            ? providerAccount.account_number.replace(/[\r\n]/g, "").trim().slice(0, 40)
            : "";
          const bankName = typeof providerAccount?.bank_name === "string"
            ? providerAccount.bank_name.replace(/[\r\n]/g, " ").trim().slice(0, 80)
            : "";
          const transferExpiry = typeof providerAccount?.expires_at === "string"
            ? providerAccount.expires_at.trim().slice(0, 50)
            : "";
          const bankTransfer = network === "bank_transfer_ng" &&
            providerAccount &&
            Number.isSafeInteger(expectedTransferAmount) &&
            expectedTransferAmount > 0 &&
            expectedTransferAmount === localAmount &&
            !!accountName &&
            /^[A-Za-z0-9-]{1,40}$/.test(accountNumber) &&
            !!bankName
            ? {
                amountExpected: expectedTransferAmount,
                accountName,
                accountNumber,
                bankName,
                ...(typeof providerAccount.bank_code === "string" ? { bankCode: providerAccount.bank_code } : {}),
                expiresAt: transferExpiry,
              }
            : undefined;
          const paymentMessage = bankTransfer
            ? makeFeexpayNigeriaTransferMessage({
                amount: bankTransfer.amountExpected,
                accountName: bankTransfer.accountName,
                accountNumber: bankTransfer.accountNumber,
                bankName: bankTransfer.bankName,
                expiresAt: bankTransfer.expiresAt,
              })
            : network === "bank_transfer_ng"
              ? Number.isSafeInteger(expectedTransferAmount) && expectedTransferAmount !== localAmount
                ? "FeexPay a indiqué un montant de virement différent de celui demandé. Aucun compte n’est affiché; ne faites pas de virement et contactez le support."
                : "FeexPay a accepté le dépôt mais n’a pas renvoyé les coordonnées bancaires. Le paiement reste en vérification; ne recommencez pas le dépôt."
              : paymentUrl
                ? `Ouvrez le lien sécurisé FeexPay pour terminer le paiement${selectedBank ? ` avec ${selectedBank.name}` : ""}. Votre solde sera crédité après confirmation.`
                : isCardNetwork || network === "pay_with_bank_ng"
                  ? "FeexPay a accepté le dépôt mais n’a pas renvoyé de lien de paiement. Le dépôt reste en vérification; ne recommencez pas."
                  : undefined;
          const persistedMeta = await updateFeexpayDepositMeta(externalDepositId, current => {
            if (current.providerReference && current.providerReference !== initiated.reference) return null;
            return {
              ...current,
              providerReference: initiated.reference,
              ...(paymentUrl ? { paymentUrl } : {}),
              ...(bankTransfer ? { bankTransfer } : {}),
              ...(paymentMessage ? { message: paymentMessage } : {}),
              ...(otpChallengeKind
                ? {
                    otpChallenge: {
                      kind: otpChallengeKind,
                      state: "awaiting_otp" as const,
                      ...(otpChallengeKind === "bmo"
                        ? { expiresAt: new Date(Date.now() + 60_000).toISOString() }
                        : {}),
                    },
                  }
                : {}),
            };
          });
          if (!persistedMeta) {
            const [latest] = await db.select().from(transactionsTable)
              .where(eq(transactionsTable.id, pendingTx.id)).limit(1);
            if (latest && latest.status !== "pending") {
              res.json(serializeWalletTransaction(latest));
            } else {
              res.status(502).json({
                error: "La référence FeexPay n'a pas pu être enregistrée. Le dépôt reste en attente de vérification; ne relancez pas le paiement.",
                depositId: externalDepositId,
                pending: true,
              });
            }
            return;
          }

          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment",
            status: "success",
            gatewayId: gatewayConfigId,
            transactionId: externalDepositId,
            responseTimeMs: Date.now() - requestStartedAt,
            metadata: { gateway: "feexpay", country: countryCode, network, methodSlug, amountLocal: localAmount, amountXof, routingSource },
          }).catch(() => {});

          if (
            otpChallengeKind &&
            normalizeFeexpayStatus(initiated.status) === "pending"
          ) {
            const otpMessage = otpChallengeKind === "bmo"
              ? "Un code de confirmation a été envoyé par SMS. Saisissez-le dans la minute; en cas d'expiration, annulez puis recommencez."
              : "Un code de confirmation a été envoyé par SMS. Saisissez-le pour valider votre dépôt.";
            res.json({
              ...toTransaction(pendingTx),
              pending: true,
              depositId: externalDepositId,
              gateway: "feexpay",
              paymentMode: "API",
              payment_url: null,
              operatorPaymentUrl: null,
              paymentOtp: null,
              requiresCustomerOtp: true,
              customerOtpType: otpChallengeKind,
              customerOtpState: "awaiting_otp",
              customerOtpExpiresAt: persistedMeta.otpChallenge?.expiresAt ?? null,
              message: otpMessage,
            });
            return;
          }

          let outcome: Awaited<ReturnType<typeof settleVerifiedFeexpayDeposit>> | null = null;
          try {
            const verifiedStatus = await client.getPaymentStatus(initiated.reference);
            outcome = await settleVerifiedFeexpayDeposit(externalDepositId, verifiedStatus);
            if (outcome.settled) await notifyFeexpayDepositCredit(outcome, pendingTx, externalDepositId);
          } catch (error) {
            logger.warn({ depositId: externalDepositId, error: (error as Error).message }, "[FeexPay] Initial status check failed; deposit remains pending");
          }

          if (outcome?.failed) {
            res.status(422).json({
              error: "Le paiement FeexPay a échoué. Vous pouvez réessayer depuis votre portefeuille.",
              depositId: externalDepositId,
              pending: false,
            });
            return;
          }
          if (outcome?.settled) {
            const [updated] = await db.select().from(transactionsTable)
              .where(eq(transactionsTable.id, pendingTx.id)).limit(1);
            res.json(serializeWalletTransaction(updated ?? pendingTx));
            return;
          }

          res.json({
            ...toTransaction(pendingTx),
            pending: true,
            depositId: externalDepositId,
            gateway: "feexpay",
            paymentMode: "API",
            payment_url: persistedMeta.paymentUrl ?? null,
            operatorPaymentUrl: null,
            paymentOtp: null,
            message: persistedMeta.message
              ?? "Confirmez la demande sur votre téléphone. Votre solde sera crédité après confirmation FeexPay.",
          });
          return;
        } catch (error) {
          const statusCode = error instanceof FeexpayApiError ? Number(error.statusCode) : 0;
          const definitiveRejection = statusCode >= 400 && statusCode < 500 &&
            ![408, 409, 425, 429].includes(statusCode);
          await db.insert(paymentRouteLogsTable).values({
            eventType: "payment",
            status: definitiveRejection ? "error" : "timeout",
            gatewayId: gatewayConfigId,
            transactionId: externalDepositId,
            responseTimeMs: Date.now() - requestStartedAt,
            errorMessage: error instanceof Error ? error.message : "FeexPay request failed",
            metadata: { gateway: "feexpay", country: countryCode, network, methodSlug, amountLocal: localAmount, amountXof, routingSource },
          }).catch(() => {});

          if (definitiveRejection) {
            await failRejectedFeexpayDeposit(externalDepositId);
            res.status(422).json({
              error: "FeexPay a refusé la demande. Vérifiez le numéro et réessayez.",
              depositId: externalDepositId,
              pending: false,
            });
          } else {
            logger.warn({ depositId: externalDepositId, statusCode: statusCode || undefined }, "[FeexPay] Initiation outcome is uncertain; deposit remains pending");
            res.status(502).json({
              error: "La réponse FeexPay est incertaine. Le dépôt reste en attente de vérification; ne relancez pas le paiement.",
              depositId: externalDepositId,
              pending: true,
            });
          }
          return;
        }
      }
    }

    res.status(422).json({
      error: "Aucun flux de paiement vérifié n'est disponible pour ce mode. Le solde n'a pas été crédité.",
    });
  },
);

/* ────────────────────────────────────────────────────────────────
 * POST /wallet/predict-provider
 * Predict mobile money provider from MSISDN (proxy to PawaPay v2)
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/predict-provider", requireAuth, async (req, res): Promise<void> => {
  const { phoneNumber, dialCode } = req.body as { phoneNumber?: string; dialCode?: string };
  if (!phoneNumber) { res.status(400).json({ error: "phoneNumber requis" }); return; }

  const pawaPayCtx = await getPawaPayClient();
  if (!pawaPayCtx) { res.status(503).json({ error: "PawaPay non configuré" }); return; }

  const msisdn = buildMSISDN(phoneNumber, dialCode);

  try {
    const result = await pawaPayCtx.client.predictProvider(msisdn);
    res.json(result ?? { provider: null, phoneNumber: msisdn });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

/* ────────────────────────────────────────────────────────────────
 * PawaPay v2 Webhook — Deposit Callback
 * URL: POST /api/wallet/pawapay/webhook
 *
 * PawaPay POSTs the final deposit status here.
 * Security: verify Content-Digest if present (optional signed callbacks).
 *
 * The callback is only a hint: query PawaPay's status endpoint and process it
 * before acknowledging. Account credit is based only on verified status data.
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/pawapay/webhook", async (req: Request, res: Response): Promise<void> => {
  try {
    /* Content-Digest verification (if signed callbacks are enabled in PawaPay dashboard) */
    const contentDigest = req.headers["content-digest"] as string | undefined;
    if (contentDigest) {
      const digestOk = Boolean(req.rawBody) && verifyContentDigest(req.rawBody!, contentDigest);
      if (!digestOk) {
        logger.error({ contentDigest, hasRawBody: !!req.rawBody }, "[PawaPay Webhook] Content-Digest MISMATCH — possible tampering, ignoring");
        res.status(400).json({ error: "Invalid Content-Digest" });
        return;
      }
      logger.info("[PawaPay Webhook] Content-Digest verified ✓");
    } else {
      logger.info("[PawaPay Webhook] No Content-Digest header — processing without signature verification");
    }

    /* PawaPay v2 sends a single object (not an array) */
    const body = req.body;
    const items: PawaPayDepositCallback[] = Array.isArray(body) ? body : [body];

    for (const item of items) {
      await processDepositCallback(item);
    }
    res.status(200).json({ received: true });
  } catch (e) {
    logger.error({ error: (e as Error).message }, "[PawaPay Webhook] Error processing deposit callback");
    res.status(503).json({ error: "Unable to verify or process deposit status; retry later." });
  }
});

/* ── Process a single v2 deposit callback ── */
async function processDepositCallback(payload: PawaPayDepositCallback): Promise<void> {
  if (!payload || typeof payload !== "object") {
    logger.warn("[PawaPay Webhook] Invalid callback payload ignored");
    return;
  }
  const { depositId, status } = payload;

  if (!depositId || !status) {
    logger.warn({ payload }, "[PawaPay Webhook] Invalid payload — missing depositId or status");
    return;
  }

  logger.info({ depositId, status }, "[PawaPay Webhook] Callback received as a status hint");
  if (status !== "COMPLETED" && status !== "FAILED") return;

  const [deposit] = await db.select().from(transactionsTable)
    .where(and(
      eq(transactionsTable.externalDepositId, depositId),
      eq(transactionsTable.type, "recharge"),
    ))
    .limit(1);
  if (!deposit || deposit.status !== "pending") {
    logger.info({ depositId }, "[PawaPay Webhook] Unknown or already processed deposit ignored");
    return;
  }

  const client = await getPawaPayClientForDeposit(deposit);
  if (!client) throw new Error("PawaPay credentials for the initiating gateway are unavailable");
  const outcome = await verifyAndSettlePawaPayDeposit(depositId, client);
  if (outcome.ignored) {
    logger.warn({ depositId }, "[PawaPay Webhook] Authoritative status did not match stored deposit evidence");
  }
  if (outcome.failed) {
    logger.warn({ depositId }, "[PawaPay Webhook] Verified failed deposit atomically marked failed");
  }
  if (!outcome.settled || !outcome.userId || outcome.amount === undefined || !outcome.transactionId) return;

  // Everything below is best-effort after the atomic credit has committed. A
  // notification/email outage must never undo or obscure the settled payment.
  try {
    const [notif] = await db.insert(notificationsTable).values({
      userId: outcome.userId,
      title: "💰 Solde rechargé",
      body: `Votre solde a été crédité de ${outcome.amount.toLocaleString("fr-FR")} FCFA avec succès.`,
      type: "deposit",
      icon: "wallet",
      link: "/wallet",
      metadata: { amount: outcome.amount, depositId, gateway: "pawapay" },
    }).returning();
    if (notif) broadcastNotification(notif);
  } catch (error) {
    logger.warn({ depositId, error: (error as Error).message }, "[PawaPay Webhook] Notification failed after settlement");
  }

  try {
    const [userRow] = await db.select({
      email: usersTable.email,
      fullName: usersTable.fullName,
      balance: usersTable.balance,
      referredBy: usersTable.referredBy,
    }).from(usersTable).where(eq(usersTable.id, outcome.userId)).limit(1);
    if (userRow?.email) {
      const phoneMatch = deposit.description?.match(/[\+\d]{8,}/);
      await sendDepositConfirmationEmail({
        userEmail: userRow.email,
        userFullName: userRow.fullName ?? "Utilisateur",
        amount: outcome.amount,
        method: deposit.method ?? "Mobile Money",
        phoneNumber: phoneMatch?.[0] ?? null,
        transactionId: outcome.transactionId,
        depositId,
        createdAt: deposit.createdAt ? new Date(deposit.createdAt) : new Date(),
        newBalance: userRow.balance,
      });
    }
    void creditReferralDepositCommission({
      depositorId: outcome.userId,
      referredBy: userRow?.referredBy,
      depositAmount: outcome.amount,
      sourceLabel: deposit.method ?? "Mobile Money",
    });
  } catch (error) {
    logger.warn({ depositId, error: (error as Error).message }, "[PawaPay Webhook] Post-settlement email/referral lookup failed");
  }
}

/* ────────────────────────────────────────────────────────────────
 * PawaPay Refund/Payout Callback
 * URL: POST /api/wallet/pawapay/refund-webhook
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/pawapay/refund-webhook", async (req: Request, res: Response): Promise<void> => {
  res.status(200).json({ received: true });

  try {
    const body = req.body;
    const items = Array.isArray(body) ? body : [body];

    for (const item of items) {
      const { refundId, depositId, status, amount } = item as {
        refundId?: string; depositId?: string; status?: string; amount?: string;
      };
      logger.info({ refundId, depositId, status, amount }, "[PawaPay Refund Webhook] Received");
    }
  } catch (e) {
    logger.error({ error: (e as Error).message }, "[PawaPay Refund Webhook] Error");
  }
});

/* ────────────────────────────────────────────────────────────────
 * Clapay Webhook — Payment Callback
 * URL: POST /api/wallet/clapay/webhook
 *
 * Clapay POSTs the final payment status here.
 * We match by transaction_id (our UUID sent at initiation).
 * Account is ONLY credited when status = "COMPLETED".
 *
 * IMPORTANT: Respond 200 immediately.
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/clapay/webhook", async (req: Request, res: Response): Promise<void> => {
  /* ── Webhook token verification (timing-safe) ──────────────────────────
   * When CLAPAY_PRIVATE_KEY is set, callback URLs include ?whs=<token>.
   * We reject any webhook that doesn't carry the correct token.
   * This prevents unauthorized actors from crediting arbitrary balances. */
  const expectedSecret = getClapayWebhookSecret();
  if (expectedSecret) {
    const { timingSafeEqual } = require("node:crypto") as typeof import("node:crypto");
    const received = String(req.query["whs"] ?? "");
    let valid = false;
    try {
      const a = Buffer.from(received.padEnd(expectedSecret.length, "\0"));
      const b = Buffer.from(expectedSecret);
      valid = a.length === b.length && timingSafeEqual(a, b);
    } catch { valid = false; }
    if (!valid) {
      logger.warn({ ip: req.ip }, "[Clapay Webhook] Invalid or missing webhook token — rejected");
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
  }

  /* Respond 200 immediately — Clapay requires a fast ACK */
  res.status(200).json({ received: true });

  try {
    const payload = req.body as ClapayWebhookPayload;
    const transactionId = payload.transaction_id;
    if (!transactionId || !payload.signature) {
      logger.warn({ hasTransactionId: Boolean(transactionId), hasSignature: Boolean(payload.signature) }, "[Clapay Webhook] Invalid payload");
      return;
    }

    const externalDepositId = makeClapayDepositId(transactionId);
    const [deposit] = await db.select().from(transactionsTable)
      .where(eq(transactionsTable.externalDepositId, externalDepositId)).limit(1);
    if (!deposit || deposit.status !== "pending") return;

    const context = await getClapayDepositMeta(externalDepositId, { clapaySignature: payload.signature });
    if (!context || context.meta.trackingId !== transactionId) {
      logger.warn({ transactionId }, "[Clapay Webhook] Callback identity does not match stored payment");
      return;
    }
    const meta = context.meta;

    const clientContext = await getClapayClient(meta.gatewayConfigId);
    if (!clientContext) {
      logger.warn({ transactionId }, "[Clapay Webhook] Cannot verify status because Clapay is not configured");
      return;
    }
    const verified = await getVerifiedClapayStatus(clientContext.client, meta, transactionId, true);
    if (!verified) {
      logger.warn({ transactionId }, "[Clapay Webhook] Signature is unknown to status API; deposit remains pending");
      return;
    }
    const persistedMeta = await persistClapayDepositMeta(externalDepositId, { clapaySignature: payload.signature });
    if (!persistedMeta) {
      logger.warn({ transactionId }, "[Clapay Webhook] Could not safely persist verified signature metadata");
      return;
    }
    if (verified.status === "failed") {
      await failClapayDeposit(externalDepositId);
      return;
    }
    if (verified.status !== "completed") return;

    const outcome = await settleVerifiedClapayDeposit(externalDepositId);
    if (!outcome.settled || !outcome.userId || outcome.amount === undefined || !outcome.transactionId) return;
    const [userRow] = await db.select({
      email: usersTable.email,
      fullName: usersTable.fullName,
      balance: usersTable.balance,
      referredBy: usersTable.referredBy,
    }).from(usersTable).where(eq(usersTable.id, outcome.userId)).limit(1);
    try {
      const [notif] = await db.insert(notificationsTable).values({
        userId: outcome.userId,
        title: "💰 Solde rechargé",
        body: `Votre solde a été crédité de ${outcome.amount.toLocaleString("fr-FR")} FCFA avec succès.`,
        type: "deposit",
        icon: "wallet",
        link: "/wallet",
        metadata: { amount: outcome.amount, depositId: transactionId, gateway: "clapay" },
      }).returning();
      if (notif) broadcastNotification(notif);
    } catch { /* Non-critical after atomic settlement. */ }
    if (userRow?.email) {
      const phoneMatch = deposit.description?.match(/[\+\d]{8,}/);
      await sendDepositConfirmationEmail({
        userEmail: userRow.email,
        userFullName: userRow.fullName ?? "Utilisateur",
        amount: outcome.amount,
        method: deposit.method ?? "Mobile Money",
        phoneNumber: phoneMatch?.[0] ?? null,
        transactionId: outcome.transactionId,
        depositId: transactionId,
        createdAt: deposit.createdAt,
        newBalance: userRow.balance,
      }).catch((e: Error) => logger.warn({ error: e.message, transactionId }, "[Clapay Webhook] Email failed"));
    }
    void creditReferralDepositCommission({
      depositorId: outcome.userId,
      referredBy: userRow?.referredBy,
      depositAmount: outcome.amount,
      sourceLabel: deposit.method ?? "Mobile Money",
    });
  } catch (e) {
    logger.error({ error: (e as Error).message }, "[Clapay Webhook] Unhandled error processing callback");
  }
});

/* FeexPay signs the exact raw request body. The payload is only an identity
 * hint; the final state always comes from FeexPay's status API. */
router.post("/wallet/feexpay/webhook", async (req: Request, res: Response): Promise<void> => {
  const secret = process.env.FEEXPAY_WEBHOOK_SECRET?.trim() ?? "";
  if (!secret) {
    res.status(503).json({ error: "FeexPay webhook signature is not configured" });
    return;
  }
  const validSignature = req.rawBody !== undefined && verifyFeexpayWebhookSignature({
    rawBody: req.rawBody,
    timestamp: req.header("x-feexpay-timestamp"),
    deliveryId: req.header("x-feexpay-delivery-id"),
    signature: req.header("x-feexpay-signature"),
    secret,
  });
  if (!validSignature) {
    logger.warn({ ip: req.ip }, "[FeexPay Webhook] Invalid signature or stale timestamp");
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const outerPayload = req.body && typeof req.body === "object"
    ? req.body as Record<string, unknown>
    : {};
  const payload = outerPayload.data && typeof outerPayload.data === "object"
    ? outerPayload.data as Record<string, unknown>
    : outerPayload;
  const reference = typeof payload.reference === "string" ? payload.reference.trim() : "";
  const callbackInfo = payload.callback_info && typeof payload.callback_info === "object"
    ? payload.callback_info as Record<string, unknown>
    : {};
  const callbackDepositId = typeof callbackInfo.simix_deposit_id === "string"
    ? callbackInfo.simix_deposit_id
    : typeof callbackInfo.depositId === "string"
      ? callbackInfo.depositId
      : "";
  const deliveryId = req.header("x-feexpay-delivery-id");
  const eventName = req.header("x-feexpay-event") ?? "unknown";

  // ACK after signature verification so FeexPay does not wait on our status API.
  res.status(200).json({ received: true });

  try {
    if (!reference || !/^[A-Za-z0-9_-]{1,160}$/.test(reference)) {
      logger.warn({ deliveryId, eventName }, "[FeexPay Webhook] Missing or invalid provider reference");
      return;
    }

    let depositId = callbackDepositId;
    let deposit = depositId
      ? (await db.select().from(transactionsTable)
          .where(and(
            eq(transactionsTable.externalDepositId, depositId),
            eq(transactionsTable.type, "recharge"),
          ))
          .limit(1))[0]
      : undefined;

    if (!deposit || !isFeexpayDeposit(deposit.externalDepositId ?? "")) {
      const pendingDeposits = await db.select().from(transactionsTable)
        .where(and(
          eq(transactionsTable.status, "pending"),
          eq(transactionsTable.type, "recharge"),
          like(transactionsTable.externalDepositId, "feexpay:%"),
        ))
        .limit(2000);
      deposit = pendingDeposits.find(candidate =>
        parseFeexpayMeta(candidate.gatewayMeta)?.providerReference === reference,
      );
      depositId = deposit?.externalDepositId ?? "";
    }
    if (!deposit || !depositId || !isFeexpayDeposit(depositId) || deposit.status !== "pending") {
      logger.info({ deliveryId, eventName }, "[FeexPay Webhook] No pending deposit matches this callback");
      return;
    }

    const meta = parseFeexpayMeta(deposit.gatewayMeta);
    if (!meta) {
      logger.warn({ depositId, deliveryId }, "[FeexPay Webhook] Stored deposit metadata is invalid");
      return;
    }
    const persistedMeta = await persistFeexpayReference(depositId, reference);
    if (!persistedMeta) {
      logger.warn({ depositId, deliveryId }, "[FeexPay Webhook] Reference does not match stored deposit");
      return;
    }
    const client = await getFeexpayClientForDeposit(persistedMeta);
    if (!client) {
      logger.warn({ depositId, deliveryId }, "[FeexPay Webhook] FeexPay credentials are unavailable");
      return;
    }

    const verifiedStatus = await client.getPaymentStatus(reference);
    const outcome = await settleVerifiedFeexpayDeposit(depositId, verifiedStatus);
    if (!outcome.settled && !outcome.failed) {
      logger.info({ depositId, deliveryId }, "[FeexPay Webhook] Status API did not confirm a terminal matching transaction");
      return;
    }
    if (outcome.settled) {
      await notifyFeexpayDepositCredit(outcome, deposit, depositId);
    }
  } catch (error) {
    logger.warn({ deliveryId, error: (error as Error).message }, "[FeexPay Webhook] Reconciliation failed; deposit remains pending");
  }
});

/* ────────────────────────────────────────────────────────────────
 * POST /wallet/deposit/:depositId/feexpay/confirm
 * Confirm an OTP challenge without persisting the customer code.
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/deposit/:depositId/feexpay/confirm", requireAuth, async (req, res): Promise<void> => {
  const depositId = String(req.params.depositId);
  const otp = typeof req.body?.otp === "string" ? req.body.otp.trim() : "";
  if (!isFeexpayDeposit(depositId)) {
    res.status(404).json({ error: "Dépôt FeexPay introuvable" });
    return;
  }
  if (!/^\d{4,10}$/.test(otp)) {
    res.status(400).json({ error: "Saisissez le code SMS reçu (4 à 10 chiffres)." });
    return;
  }

  const [deposit] = await db.select().from(transactionsTable)
    .where(and(
      eq(transactionsTable.externalDepositId, depositId),
      eq(transactionsTable.userId, req.user!.id),
      eq(transactionsTable.type, "recharge"),
    ))
    .limit(1);
  if (!deposit) { res.status(404).json({ error: "Dépôt introuvable" }); return; }
  if (deposit.status !== "pending") { res.json(serializeWalletTransaction(deposit)); return; }

  const meta = parseFeexpayMeta(deposit.gatewayMeta);
  const challenge = meta?.otpChallenge;
  if (!meta || !challenge || challenge.state !== "awaiting_otp") {
    res.status(409).json({ error: "Aucune confirmation OTP FeexPay n'est en attente pour ce dépôt.", pending: true });
    return;
  }
  if (challenge.expiresAt && Date.parse(challenge.expiresAt) <= Date.now()) {
    res.status(410).json({
      error: "Le code B-MO a expiré. Annulez cette demande puis recommencez pour recevoir un nouveau code.",
      pending: true,
      depositId,
      customerOtpExpired: true,
    });
    return;
  }
  if (challenge.kind === "bmo" && !meta.providerReference) {
    res.status(409).json({ error: "La référence B-MO est absente; la demande reste en attente de vérification.", pending: true, depositId });
    return;
  }

  const client = await getFeexpayClientForDeposit(meta);
  if (!client) {
    res.status(503).json({ error: "Les identifiants FeexPay nécessaires à cette confirmation sont indisponibles.", pending: true, depositId });
    return;
  }

  const claimed = await updateFeexpayDepositMeta(depositId, current => {
    if (current.otpChallenge?.state !== "awaiting_otp" || current.otpChallenge.kind !== challenge.kind) return null;
    if (current.otpChallenge.expiresAt && Date.parse(current.otpChallenge.expiresAt) <= Date.now()) return null;
    return { ...current, otpChallenge: { ...current.otpChallenge, state: "confirming" } };
  });
  if (!claimed) {
    res.status(409).json({ error: "Cette confirmation est déjà en cours ou le code a expiré.", pending: true, depositId });
    return;
  }

  try {
    const response = challenge.kind === "bmo"
      ? await client.confirmBmo(meta.providerReference!, otp)
      : await client.initiatePayin({
          network: meta.network,
          amount: meta.amountLocal,
          phoneNumber: meta.phoneNumber,
          firstName: req.user!.fullName?.trim().split(/\s+/)[0],
          lastName: req.user!.fullName?.trim().split(/\s+/).slice(1).join(" "),
          email: req.user!.email ?? undefined,
          otp,
          description: `Recharge Simix ${deposit.method ?? "Coris Money"}`,
          callbackInfo: { simix_deposit_id: depositId, simix_transaction_id: deposit.id },
          idempotencyKey: `${meta.idempotencyKey}-otp`,
        });

    const responseReference = typeof response.reference === "string" ? response.reference.trim() : "";
    if (challenge.kind === "bmo" && responseReference && responseReference !== meta.providerReference) {
      await updateFeexpayDepositMeta(depositId, current => ({
        ...current,
        otpChallenge: current.otpChallenge ? { ...current.otpChallenge, state: "uncertain" } : undefined,
      }));
      res.status(502).json({
        error: "La référence de confirmation B-MO ne correspond pas à la demande. Le dépôt reste en attente de vérification.",
        pending: true,
        depositId,
      });
      return;
    }

    const finalReference = responseReference || meta.providerReference;
    if (!finalReference) {
      await updateFeexpayDepositMeta(depositId, current => ({
        ...current,
        otpChallenge: current.otpChallenge ? { ...current.otpChallenge, state: "uncertain" } : undefined,
      }));
      res.status(502).json({
        error: "FeexPay n'a pas fourni de référence après le code OTP. Le dépôt reste en attente de vérification.",
        pending: true,
        depositId,
      });
      return;
    }

    const persisted = await updateFeexpayDepositMeta(depositId, current => {
      if (current.otpChallenge?.state !== "confirming") return null;
      return {
        ...current,
        providerReference: finalReference,
        otpChallenge: current.otpChallenge ? { ...current.otpChallenge, state: "confirmed" } : undefined,
      };
    });
    if (!persisted) {
      res.status(502).json({
        error: "La confirmation est reçue mais son état n'a pas pu être enregistré. Le dépôt reste en attente de vérification.",
        pending: true,
        depositId,
      });
      return;
    }

    const responseWithReference: FeexpayPaymentResponse = { ...response, reference: responseReference || finalReference };
    let outcome = await settleVerifiedFeexpayDeposit(depositId, responseWithReference);
    if (!outcome.settled && !outcome.failed) {
      try {
        const status = await client.getPaymentStatus(finalReference);
        outcome = await settleVerifiedFeexpayDeposit(depositId, {
          ...status,
          reference: status.reference || finalReference,
        });
      } catch (error) {
        logger.warn({ depositId, error: (error as Error).message }, "[FeexPay OTP] Status check failed after confirmation");
      }
    }

    if (outcome.settled) {
      await notifyFeexpayDepositCredit(outcome, deposit, depositId);
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, deposit.id)).limit(1);
      res.json(serializeWalletTransaction(updated ?? deposit));
      return;
    }
    if (outcome.failed) {
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, deposit.id)).limit(1);
      res.status(422).json({
        ...serializeWalletTransaction(updated ?? deposit),
        error: "FeexPay a refusé le code ou le paiement. Recommencez une nouvelle demande.",
        pending: false,
      });
      return;
    }

    res.json({
      ...serializeWalletTransaction(deposit),
      pending: true,
      depositId,
      requiresCustomerOtp: false,
      message: "Code reçu par FeexPay. Le statut final est en cours de vérification.",
    });
  } catch (error) {
    const statusCode = error instanceof FeexpayApiError ? Number(error.statusCode) : 0;
    if (challenge.kind === "coris" && statusCode >= 400 && statusCode < 500 && ![408, 409, 425, 429].includes(statusCode)) {
      await updateFeexpayDepositMeta(depositId, current => ({
        ...current,
        otpChallenge: current.otpChallenge ? { ...current.otpChallenge, state: "awaiting_otp" } : undefined,
      }));
      res.status(422).json({
        error: "FeexPay n'a pas accepté ce code. Vérifiez le SMS puis saisissez le code correct.",
        requiresOtp: true,
      });
      return;
    }

    if (challenge.kind === "bmo" && statusCode >= 400 && statusCode < 500 && ![408, 409, 425, 429].includes(statusCode)) {
      let cancellationOutcome: Awaited<ReturnType<typeof settleVerifiedFeexpayDeposit>> | null = null;
      try {
        if (meta.providerReference) await client.cancelBmo(meta.providerReference);
        if (meta.providerReference) {
          const providerStatus = await client.getPaymentStatus(meta.providerReference);
          const finalStatus = normalizeFeexpayStatus(providerStatus.status);
          if (finalStatus === "failed" || finalStatus === "completed") {
            cancellationOutcome = await settleVerifiedFeexpayDeposit(depositId, {
              ...providerStatus,
              reference: providerStatus.reference || meta.providerReference,
            });
            if (cancellationOutcome.settled) {
              await notifyFeexpayDepositCredit(cancellationOutcome, deposit, depositId);
            }
          }
        }
      } catch (cancelError) {
        logger.warn({ depositId, error: (cancelError as Error).message }, "[FeexPay OTP] B-MO cancellation after rejection failed");
      }
      if (cancellationOutcome?.settled || cancellationOutcome?.failed) {
        const [updated] = await db.select().from(transactionsTable)
          .where(eq(transactionsTable.id, deposit.id)).limit(1);
        if (cancellationOutcome.settled) {
          res.json(serializeWalletTransaction(updated ?? deposit));
        } else {
          res.status(422).json({
            ...serializeWalletTransaction(updated ?? deposit),
            error: "FeexPay a refusé le code ou le paiement. Recommencez une nouvelle demande.",
            pending: false,
          });
        }
        return;
      }
    }

    await updateFeexpayDepositMeta(depositId, current => ({
      ...current,
      otpChallenge: current.otpChallenge ? { ...current.otpChallenge, state: "uncertain" } : undefined,
    }));
    logger.warn(
      { depositId, statusCode: statusCode || undefined },
      "[FeexPay OTP] Confirmation outcome is uncertain; deposit remains pending",
    );
    res.status(502).json({
      error: "La confirmation FeexPay est incertaine. Le dépôt reste en attente; ne relancez pas le paiement.",
      pending: true,
      depositId,
    });
  }
});

/* ────────────────────────────────────────────────────────────────
 * POST /wallet/deposit/:depositId/cancel
 * ──────────────────────────────────────────────────────────────── */
router.post("/wallet/deposit/:depositId/cancel", requireAuth, async (req, res): Promise<void> => {
  const depositId = String(req.params.depositId);
  const [tx] = await db.select().from(transactionsTable)
    .where(and(
      eq(transactionsTable.externalDepositId, depositId),
      eq(transactionsTable.userId, req.user!.id),
      eq(transactionsTable.type, "recharge"),
    ))
    .limit(1);
  if (!tx) { res.status(404).json({ error: "Dépôt introuvable" }); return; }
  if (isFeexpayDeposit(depositId)) {
    const meta = parseFeexpayMeta(tx.gatewayMeta);
    const challenge = meta?.otpChallenge;
    if (tx.status !== "pending") { res.json(serializeWalletTransaction(tx)); return; }
    const cancellationAllowed = challenge &&
      (challenge.kind === "bmo"
        ? ["awaiting_otp", "confirmed", "uncertain"].includes(challenge.state)
        : challenge.state === "awaiting_otp");
    if (!meta || !challenge || !cancellationAllowed) {
      res.status(409).json({ error: "Ce dépôt FeexPay ne peut pas être annulé dans son état actuel.", pending: true });
      return;
    }
    const client = await getFeexpayClientForDeposit(meta);
    if (!client) { res.status(503).json({ error: "FeexPay n'est pas configuré.", pending: true }); return; }
    try {
      if (challenge.kind === "bmo") {
        if (!meta.providerReference) {
          res.status(409).json({ error: "La référence B-MO est absente; le dépôt reste en attente.", pending: true });
          return;
        }
        await client.cancelBmo(meta.providerReference);
        const providerStatus = await client.getPaymentStatus(meta.providerReference);
        const normalized: FeexpayPaymentResponse = {
          ...providerStatus,
          reference: providerStatus.reference || meta.providerReference,
        };
        const outcome = await settleVerifiedFeexpayDeposit(depositId, normalized);
        if (outcome.settled) await notifyFeexpayDepositCredit(outcome, tx, depositId);
        if (!outcome.settled && !outcome.failed && normalizeFeexpayStatus(providerStatus.status) === "pending") {
          res.status(502).json({ error: "B-MO n'a pas encore confirmé l'annulation. Le dépôt reste en attente.", pending: true });
          return;
        }
      } else if (challenge.state === "awaiting_otp") {
        /* Coris charges only after the second request includes the customer's OTP. */
        await failRejectedFeexpayDeposit(depositId);
      } else {
        res.status(409).json({ error: "La demande Coris est déjà confirmée; son statut doit être vérifié.", pending: true });
        return;
      }
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, tx.id)).limit(1);
      res.json(serializeWalletTransaction(updated ?? tx));
    } catch (error) {
      logger.warn({ depositId, error: (error as Error).message }, "[FeexPay Cancel] Provider cancellation failed");
      res.status(502).json({ error: "Impossible de confirmer l'annulation FeexPay. Le dépôt reste en attente.", pending: true });
    }
    return;
  }
  if (!isClapayDeposit(depositId)) {
    res.status(400).json({ error: "L'annulation n'est pas disponible pour cette passerelle." });
    return;
  }
  if (tx.status !== "pending") { res.json(serializeWalletTransaction(tx)); return; }

  const meta = await persistClapayDepositMeta(depositId);
  if (!meta?.clapaySignature) { res.status(409).json({ error: "La signature ou les données vérifiables du paiement ne sont pas encore disponibles." }); return; }
  const clapayContext = await getClapayClient(meta.gatewayConfigId);
  if (!clapayContext) { res.status(503).json({ error: "Clapay n'est pas configuré." }); return; }

  try {
    const verified = await getVerifiedClapayStatus(
      clapayContext.client, meta, extractClapayTransactionId(depositId), true,
    );
    if (verified?.status === "completed") {
      await settleVerifiedClapayDeposit(depositId);
    } else if (verified?.status === "failed") {
      await failClapayDeposit(depositId);
    } else if (verified?.status === "pending") {
      const cancellation = await clapayContext.client.cancelPayment(meta.clapaySignature);
      if (!isClapayCancellationAcknowledged(cancellation)) {
        res.status(502).json({
          error: cancellation.message ?? "Clapay n'a pas confirmé l'annulation. Le paiement reste en attente.",
          pending: true,
        });
        return;
      }
      await failClapayDeposit(depositId);
    } else {
      res.status(409).json({
        error: "Clapay ne confirme pas que ce paiement est toujours initié; il n'a pas été annulé.",
        pending: true,
      });
      return;
    }
    const [updated] = await db.select().from(transactionsTable)
      .where(eq(transactionsTable.id, tx.id)).limit(1);
    res.json(serializeWalletTransaction(updated ?? tx));
  } catch (error) {
    logger.warn({ depositId, error: (error as Error).message }, "[Clapay Cancel] Status check or cancellation failed");
    res.status(502).json({ error: "Impossible de vérifier ou d'annuler ce paiement auprès de Clapay.", pending: true });
  }
});

/* ────────────────────────────────────────────────────────────────
 * GET /wallet/deposit/:depositId/status
 * Poll the selected gateway for live deposit status.
 * ──────────────────────────────────────────────────────────────── */
router.get("/wallet/deposit/:depositId/status", requireAuth, async (req, res): Promise<void> => {
  const depositId = String(req.params.depositId);
  const user = req.user!;

  const [tx] = await db.select().from(transactionsTable)
    .where(and(
      eq(transactionsTable.externalDepositId, depositId),
      eq(transactionsTable.userId, user.id),
      eq(transactionsTable.type, "recharge"),
    ))
    .limit(1);

  if (!tx) { res.status(404).json({ error: "Dépôt introuvable" }); return; }

  const clapayDeposit = isClapayDeposit(depositId);
  const banffPayDeposit = isBanffPayDeposit(depositId);
  const feexpayDeposit = isFeexpayDeposit(depositId);
  let clapayMeta: NormalizedClapayGatewayMeta | null = null;

  /* Only poll if transaction is still pending */
  if (tx.status === "pending") {
    if (banffPayDeposit) {
      const meta = parseBanffPayMeta(tx.gatewayMeta);
      const context = meta ? await getBanffPayClient(meta.gatewayConfigId) : null;
      if (context && meta) {
        try {
          const providerStatus = await context.client.getTransactionStatus(meta.merchantTransactionId);
          const statusCode = getBanffPayStatusCode(providerStatus);
          if (statusCode === "00") {
            const outcome = await settleVerifiedBanffPayDeposit(depositId, providerStatus);
            if (outcome.settled && outcome.userId && outcome.amount !== undefined) {
              void creditReferralDepositCommission({
                depositorId: outcome.userId,
                referredBy: user.referredBy,
                depositAmount: outcome.amount,
                sourceLabel: tx.method ?? "Mobile Money",
              });
            }
          } else if (statusCode === "99") {
            await failVerifiedBanffPayDeposit(depositId, providerStatus);
          }
        } catch (error) {
          logger.warn(
            { depositId, error: (error as Error).message },
            "[BanffPay Poll] Status check failed; transaction remains pending",
          );
        }
      }
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, tx.id)).limit(1);
      res.json(serializeWalletTransaction(updated ?? tx));
      return;
    }

    if (feexpayDeposit) {
      const meta = parseFeexpayMeta(tx.gatewayMeta);
      const client = meta ? await getFeexpayClientForDeposit(meta) : null;
      if (client && meta?.providerReference) {
        try {
          const bmoOtpExpired = meta.otpChallenge?.kind === "bmo" &&
            meta.otpChallenge.state === "awaiting_otp" &&
            !!meta.otpChallenge.expiresAt &&
            Date.parse(meta.otpChallenge.expiresAt) <= Date.now();
          if (bmoOtpExpired) {
            await client.cancelBmo(meta.providerReference).catch(error => {
              logger.warn({ depositId, error: (error as Error).message }, "[FeexPay Poll] B-MO OTP expired; cancellation request failed");
            });
            await updateFeexpayDepositMeta(depositId, current => {
              if (current.otpChallenge?.kind !== "bmo" || current.otpChallenge.state !== "awaiting_otp") return null;
              return { ...current, otpChallenge: { ...current.otpChallenge, state: "uncertain" } };
            });
          }
          const providerStatus = await client.getPaymentStatus(meta.providerReference);
          const outcome = await settleVerifiedFeexpayDeposit(depositId, {
            ...providerStatus,
            reference: providerStatus.reference || meta.providerReference,
          });
          if (outcome.settled) {
            await notifyFeexpayDepositCredit(outcome, tx, depositId);
          }
        } catch (error) {
          logger.warn(
            { depositId, error: (error as Error).message },
            "[FeexPay Poll] Status verification failed; transaction remains pending",
          );
        }
      }
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, tx.id)).limit(1);
      res.json(serializeWalletTransaction(updated ?? tx));
      return;
    }

    if (clapayDeposit) {
      clapayMeta = await persistClapayDepositMeta(depositId);
      const clapayContext = await getClapayClient(clapayMeta?.gatewayConfigId);
      if (clapayContext && clapayMeta?.clapaySignature) {
        try {
          const trackingId = extractClapayTransactionId(depositId);
          const verified = await getVerifiedClapayStatus(clapayContext.client, clapayMeta, trackingId);
          if (verified?.status === "completed") {
            const outcome = await settleVerifiedClapayDeposit(depositId);
            if (outcome.settled && outcome.userId && outcome.amount !== undefined) {
              void creditReferralDepositCommission({
                depositorId: outcome.userId,
                referredBy: user.referredBy,
                depositAmount: outcome.amount,
                sourceLabel: tx.method ?? "Mobile Money",
              });
            }
          } else if (verified?.status === "failed") {
            await failClapayDeposit(depositId);
          }
        } catch (error) {
          logger.warn({ depositId, error: (error as Error).message }, "[Clapay Poll] Status verification failed; transaction remains pending");
        }
      }
      const [updated] = await db.select().from(transactionsTable)
        .where(eq(transactionsTable.id, tx.id)).limit(1);
      res.json(serializeWalletTransaction(updated ?? tx));
      return;
    }

    const pawaPayClient = await getPawaPayClientForDeposit(tx);
    if (pawaPayClient) {
      try {
        const outcome = await verifyAndSettlePawaPayDeposit(depositId, pawaPayClient);
        if (outcome.settled && outcome.userId && outcome.amount !== undefined) {
          void creditReferralDepositCommission({
            depositorId: outcome.userId,
            referredBy: user.referredBy,
            depositAmount: outcome.amount,
            sourceLabel: tx.method ?? "Mobile Money",
          });
        }
      } catch (e) {
        logger.warn({ error: (e as Error).message }, "[PawaPay Poll] Status check failed");
      }
    }
    const [updated] = await db.select().from(transactionsTable)
      .where(eq(transactionsTable.id, tx.id)).limit(1);
    res.json(serializeWalletTransaction(updated ?? tx));
    return;
  }

  res.json(serializeWalletTransaction(tx));
});

/* ────────────────────────────────────────────────────────────────
 * GET /wallet/transactions
 * ──────────────────────────────────────────────────────────────── */
router.get(
  "/wallet/transactions",
  requireAuth,
  async (req, res): Promise<void> => {
    const user = req.user!;
    const rows = await db
      .select()
      .from(transactionsTable)
      .where(eq(transactionsTable.userId, user.id))
      .orderBy(desc(transactionsTable.createdAt))
      .limit(100);
    res.json(rows.map(serializeWalletTransaction));
  },
);

/* ────────────────────────────────────────────────────────────────
 * GET /wallet/payment-methods
 * ──────────────────────────────────────────────────────────────── */
router.get(
  "/wallet/payment-methods",
  async (req, res): Promise<void> => {
    const countryCode = req.query.countryCode as string | undefined;

    if (countryCode) {
      const rows = await db
        .select({
          id: paymentMethodsTable.id,
          name: paymentMethodsTable.name,
          slug: paymentMethodsTable.slug,
          description: paymentMethodsTable.description,
          color: paymentMethodsTable.color,
          logoUrl: sql<string | null>`COALESCE(${paymentMethodsTable.logoUrl}, ${mobileOperatorsTable.logoUrl})`,
          recommended: paymentMethodsTable.recommended,
          sortOrder: paymentMethodsTable.sortOrder,
          minDeposit: countryPaymentConfigsTable.minDeposit,
          feePercent: countryPaymentConfigsTable.feePercent,
        })
        .from(paymentMethodsTable)
        .innerJoin(
          countryPaymentConfigsTable,
          and(
            eq(countryPaymentConfigsTable.methodSlug, paymentMethodsTable.slug),
            eq(countryPaymentConfigsTable.countryCode, countryCode),
            eq(countryPaymentConfigsTable.enabled, true),
          ),
        )
        .leftJoin(
          mobileOperatorsTable,
          eq(mobileOperatorsTable.slug, paymentMethodsTable.slug),
        )
        .orderBy(asc(paymentMethodsTable.sortOrder));

      res.json(rows.map(r => ({
        ...toPaymentMethod(r),
        minDeposit: r.minDeposit,
        feePercent: r.feePercent,
      })));
      return;
    }

    const rows = await db
      .select({
        id: paymentMethodsTable.id,
        name: paymentMethodsTable.name,
        slug: paymentMethodsTable.slug,
        description: paymentMethodsTable.description,
        color: paymentMethodsTable.color,
        logoUrl: sql<string | null>`COALESCE(${paymentMethodsTable.logoUrl}, ${mobileOperatorsTable.logoUrl})`,
        recommended: paymentMethodsTable.recommended,
        sortOrder: paymentMethodsTable.sortOrder,
      })
      .from(paymentMethodsTable)
      .leftJoin(
        mobileOperatorsTable,
        eq(mobileOperatorsTable.slug, paymentMethodsTable.slug),
      )
      .orderBy(asc(paymentMethodsTable.sortOrder));
    res.json(rows.map(toPaymentMethod));
  },
);

/* ────────────────────────────────────────────────────────────────
 * GET /wallet/deposit-countries
 * Only Sub-Saharan African countries (no Maghreb / non-Africa)
 * ──────────────────────────────────────────────────────────────── */
const SUBSAHARAN_AFRICA_CODES = [
  "ZA","AO","BJ","BW","BF","BI","CM","CV","TD","KM","CG","CI",
  "DJ","SZ","ET","GA","GM","GH","GN","GQ","GW","KE","LS","LR",
  "MG","MW","ML","MU","MZ","NA","NE","NG","UG","RW","SN","SC",
  "SL","SO","SS","ST","CF","TZ","TG","ZM","ZW","ER","CD","BI",
];

router.get(
  "/wallet/deposit-countries",
  async (_req, res): Promise<void> => {
    const rows = await db
      .selectDistinctOn([countriesTable.code], {
        code: countriesTable.code,
        name: countriesTable.name,
        flag: countriesTable.flag,
        dialCode: countriesTable.dialCode,
        sortOrder: countriesTable.sortOrder,
        popular: countriesTable.popular,
      })
      .from(countriesTable)
      .innerJoin(
        countryPaymentConfigsTable,
        and(
          eq(countryPaymentConfigsTable.countryCode, countriesTable.code),
          eq(countryPaymentConfigsTable.enabled, true),
        ),
      )
      .where(inArray(countriesTable.code, SUBSAHARAN_AFRICA_CODES))
      .orderBy(countriesTable.code, asc(countriesTable.sortOrder));

    res.json(rows);
  },
);

export default router;
