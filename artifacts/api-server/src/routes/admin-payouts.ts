/**
 * Admin Payouts — Merchant withdrawal routes
 *
 *  GET  /admin/payouts/clapay/countries            — Clapay supported countries
 *  GET  /admin/payouts/clapay/operators/:country   — Clapay operators supporting CASHIN payout
 *  POST /admin/payouts/clapay                      — Initiate Clapay payout
 */

import { Router, type IRouter, type Request, type Response } from "express";
import { eq, desc } from "drizzle-orm";
import { requireAdminJwt } from "../lib/admin-jwt-middleware";
import {
  ClapayClient,
  clapayOperatorSupportsMethod,
  formatClapayPhone,
} from "../lib/clapay";
import { resolveClapayCredentials } from "../lib/gateway-credentials";
import { logger } from "../lib/logger";
import { getSafeErrorMessage } from "../lib/http-errors";
import { db, payoutsTable } from "@workspace/db";
import {
  getPayoutById,
  initiatePayout,
  normalizePayoutRecord,
  registerPayout,
  refreshPayout,
  PayoutValidationError,
} from "../lib/payout-service";

const router: IRouter = Router();

/* Public callbacks are only reconciliation hints. Never settle a payout from
   webhook contents: the provider's authenticated status API is authoritative. */
router.post("/payouts/clapay/webhook", async (req, res): Promise<void> => {
  const payload = (req.body ?? {}) as Record<string, unknown>;
  const transactionId = String(payload.transaction_id ?? "");
  const signature = String(payload.signature ?? "");
  const [payout] = await db.select().from(payoutsTable).where(
    transactionId
      ? eq(payoutsTable.externalId, transactionId)
      : eq(payoutsTable.signature, signature),
  ).limit(1);
  if (payout?.gateway === "clapay") {
    await refreshPayout(payout.id, signature || undefined);
  }
  res.status(202).json({ received: true });
});

router.use(requireAdminJwt);

function requireAdmin(req: Request, res: Response, next: () => void): void {
  if (req.adminPayload) { next(); return; }
  if (!(req as unknown as { user?: { isAdmin?: boolean } }).user?.isAdmin) {
    res.status(403).json({ error: "Accès réservé aux administrateurs" });
    return;
  }
  next();
}

/* ═══════════════════════════════════════════════════════════════
 * CLAPAY
 * ═══════════════════════════════════════════════════════════════ */

/**
 * GET /admin/payouts/clapay/countries
 * Returns all Clapay-supported countries.
 */
router.get("/admin/payouts/clapay/countries", requireAdmin, async (req, res): Promise<void> => {
  try {
    const creds = await resolveClapayCredentials();
    if (!creds) {
      res.status(503).json({ error: "Clapay non configuré — ajoutez un token Clapay dans les paramètres" });
      return;
    }
    const client = new ClapayClient(creds.token, creds.baseUrl);
    const countries = await client.getCountries();
    res.json({ countries });
  } catch (err) {
    logger.error({ err }, "[admin-payouts] Clapay countries fetch failed");
    res.status(500).json({ error: getSafeErrorMessage(err) });
  }
});

/**
 * GET /admin/payouts/clapay/operators/:country
 * Returns operators for a country that support payout/CASHIN.
 */
router.get("/admin/payouts/clapay/operators/:country", requireAdmin, async (req, res): Promise<void> => {
  const country = Array.isArray(req.params.country) ? req.params.country[0] ?? "" : req.params.country ?? "";
  try {
    const creds = await resolveClapayCredentials();
    if (!creds) {
      res.status(503).json({ error: "Clapay non configuré" });
      return;
    }
    const client = new ClapayClient(creds.token, creds.baseUrl);
    const all = await client.getOperators(country);
    const payoutOperators = all
      .filter((op) => op.active)
      .map((op) => ({
        name: op.name,
        codeoperator: op.codeoperator,
        operatorCode: op.codeoperator,
        payoutCode: op.codeoperator,
        cashinCode: (op.code?.CASHIN && op.code.CASHIN !== "none") ? op.code.CASHIN : null,
        cashoutCode: (op.code?.CASHOUT && op.code.CASHOUT !== "none") ? op.code.CASHOUT : null,
        merchantCode: (op.code?.MERCHANT && op.code.MERCHANT !== "none") ? op.code.MERCHANT : null,
        logo: op.logo,
        requiresOtp: op.otpstarter?.CASHIN ?? false,
        supportsPayout: clapayOperatorSupportsMethod(op, "CASHIN"),
        supportsCashout: clapayOperatorSupportsMethod(op, "CASHOUT"),
      }));
    res.json({ operators: payoutOperators });
  } catch (err) {
    logger.error({ err, country }, "[admin-payouts] Clapay operators fetch failed");
    res.status(500).json({ error: getSafeErrorMessage(err) });
  }
});

/**
 * POST /admin/payouts/clapay
 * Initiate a Clapay payout (merchant → recipient mobile money).
 *
 * Body: { phoneNumber, dialCode, countryCode, operatorCode, amount, idempotencyKey, operatorOtp? }
 */
router.post("/admin/payouts/clapay", requireAdmin, async (req, res): Promise<void> => {
  const { phoneNumber, dialCode, countryCode, operatorCode, amount, idempotencyKey, operatorOtp } = (req.body ?? {}) as {
    phoneNumber?: string;
    dialCode?: string;
    countryCode?: string;
    operatorCode?: string;
    amount?: string | number;
    idempotencyKey?: string;
    operatorOtp?: string;
  };

  if (!phoneNumber || !countryCode || !operatorCode || amount === undefined || !idempotencyKey?.trim()) {
    res.status(400).json({ error: "Champs requis : phoneNumber, countryCode, operatorCode, amount, idempotencyKey" });
    return;
  }

  const amountNum = Number(amount);
  if (!Number.isSafeInteger(amountNum) || amountNum <= 0) {
    res.status(400).json({ error: "Le montant Clapay doit être un entier positif." });
    return;
  }

  try {
    const creds = await resolveClapayCredentials();
    if (!creds) {
      res.status(503).json({ error: "Clapay non configuré" });
      return;
    }

    const client = new ClapayClient(creds.token, creds.baseUrl);
    const countryCodeNormalized = countryCode.trim().toUpperCase();
    const operators = await client.getOperators(countryCodeNormalized);
    const operator = operators.find(op => op.active && op.codeoperator.toLowerCase() === operatorCode.trim().toLowerCase());
    if (!operator || !clapayOperatorSupportsMethod(operator, "CASHIN")) {
      res.status(422).json({ error: "L'opérateur sélectionné ne prend pas en charge les payouts CASHIN." });
      return;
    }
    if (operator.otpstarter?.CASHIN && !operatorOtp?.trim()) {
      res.status(422).json({ error: "Un code OTP opérateur est requis pour ce payout." });
      return;
    }
    const countries = await client.getCountries(countryCodeNormalized);
    const country = countries.find(item => item.code.toUpperCase() === countryCodeNormalized);
    if (!country?.currency) {
      res.status(422).json({ error: "Clapay ne fournit aucune devise pour ce pays." });
      return;
    }
    const formattedPhone = formatClapayPhone(phoneNumber, dialCode, countryCodeNormalized);
    const registered = await registerPayout({
      gateway: "clapay",
      actorId: req.adminPayload?.sub ?? req.user?.id ?? "unknown",
      idempotencyKey: idempotencyKey.trim(),
      phone: formattedPhone,
      provider: operator.codeoperator,
      country: countryCodeNormalized,
      currency: country.currency.toUpperCase(),
      amount: String(amountNum),
    });
    if (registered.kind === "conflict") {
      res.status(409).json({ error: "Cette clé d'idempotence a déjà été utilisée pour une demande différente." });
      return;
    }
    if (registered.kind === "created") {
      try {
        await initiatePayout(registered.payout, operatorOtp?.trim());
      } catch (err) {
        logger.warn({ payoutId: registered.payout.id, err: (err as Error).message }, "[admin-payouts] Clapay outcome unknown; record remains pending");
      }
    } else if (registered.payout.status === "pending" && !registered.payout.initiationClaimedAt) {
      try {
        /* A null claim proves no attempt was started before a process crash.
           The atomic claim still permits only one replay to send. */
        await initiatePayout(registered.payout, operatorOtp?.trim());
      } catch (err) {
        logger.warn({ payoutId: registered.payout.id, err: (err as Error).message }, "[admin-payouts] Clapay first attempt outcome unknown; record remains pending");
      }
    } else if (registered.payout.status === "pending") {
      await refreshPayout(registered.payout.id);
    }
    const payout = await getPayoutById(registered.payout.id);
    res.json(normalizePayoutRecord(payout ?? registered.payout));
  } catch (err) {
    logger.error({ err: (err as Error).message }, "[admin-payouts] Clapay payout validation failed");
    res.status(503).json({ error: getSafeErrorMessage(err) });
  }
});

router.get("/admin/payouts/history", requireAdmin, async (_req, res): Promise<void> => {
  const rows = await db.select().from(payoutsTable)
    .orderBy(desc(payoutsTable.createdAt)).limit(250);
  res.json({ payouts: rows.map(normalizePayoutRecord) });
});

router.post("/admin/payouts/:id/refresh", requireAdmin, async (req, res): Promise<void> => {
  const id = Array.isArray(req.params.id) ? req.params.id[0] ?? "" : req.params.id ?? "";
  const payout = await refreshPayout(id);
  if (!payout) {
    res.status(404).json({ error: "Payout introuvable" });
    return;
  }
  res.json(normalizePayoutRecord(payout));
});

export default router;
