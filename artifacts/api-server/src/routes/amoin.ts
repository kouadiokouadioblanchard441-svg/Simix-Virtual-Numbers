import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  db,
  emailQueueTable,
  emailSendLogsTable,
  systemSettingsTable,
  transactionsTable,
  usersTable,
} from "@workspace/db";
import { requireAdminJwt } from "../lib/admin-jwt-middleware";
import { encrypt, maskApiKey } from "../lib/email-router/crypto";
import { amoinActivationBlockReason } from "../lib/amoin-control";
import {
  AMOIN_DEFAULTS,
  AMOIN_SETTING_KEYS,
  getAmoinReadiness,
  getAmoinStats,
  getAmoinUnsubscribeToken,
  unsubscribeFromAmoinMarketing,
} from "../lib/amoin-agent";

const router: IRouter = Router();
const uuidSchema = z.string().uuid();
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/i);
const AmoinConfigBody = z.object({
  enabled: z.boolean(),
  paymentFollowupsEnabled: z.boolean(),
  paymentFollowupHours: z.number().int().min(1).max(72),
  monthlyCampaignsEnabled: z.boolean(),
  monthlyDailyLimit: z.number().int().min(1).max(500),
  monthlyTopic: z.string().trim().min(8).max(500),
  groqModel: z.string().trim().max(100).optional().default(""),
  groqApiKey: z.string().trim().max(500).optional(),
}).strict();
const AmoinFollowupsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

function setNoIndexHeaders(res: Response): void {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Cache-Control", "no-store");
  res.type("html");
}

function htmlPage(title: string, message: string, action?: string): string {
  const safeTitle = title.replace(/[<>&"]/g, "");
  const safeMessage = message.replace(/[<>&"]/g, "");
  const safeAction = action?.replace(/[<>&"]/g, "");
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${safeTitle}</title></head><body style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:48px auto;padding:0 20px;color:#222"><h1>${safeTitle}</h1><p>${safeMessage}</p>${safeAction ? `<p>${safeAction}</p>` : ""}</body></html>`;
}

function tokenIsValid(userId: string, token: string): boolean {
  try {
    const expected = Buffer.from(getAmoinUnsubscribeToken(userId), "hex");
    const supplied = Buffer.from(token, "hex");
    return expected.length === supplied.length && timingSafeEqual(expected, supplied);
  } catch {
    return false;
  }
}

router.get("/amoin/unsubscribe", async (req: Request, res: Response): Promise<void> => {
  setNoIndexHeaders(res);
  const parsed = z.object({ userId: uuidSchema, token: tokenSchema }).safeParse(req.query);
  if (!parsed.success || !tokenIsValid(parsed.data.userId, parsed.data.token)) {
    res.status(400).send(htmlPage("Lien invalide", "Ce lien de désinscription est invalide ou a expiré."));
    return;
  }

  const { userId, token } = parsed.data;
  res.send(`<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Préférences e-mail — Simix</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:48px auto;padding:0 20px;color:#222">
  <h1>Se désabonner des e-mails promotionnels</h1>
  <p>Confirmez votre choix pour ne plus recevoir les campagnes promotionnelles d’Amoin.</p>
  <form method="post" action="/api/amoin/unsubscribe">
    <input type="hidden" name="userId" value="${userId}">
    <input type="hidden" name="token" value="${token}">
    <button type="submit" style="border:0;border-radius:8px;padding:12px 18px;background:#6d28d9;color:#fff;font-size:15px;cursor:pointer">Confirmer le désabonnement</button>
  </form>
</body></html>`);
});

router.post("/amoin/unsubscribe", async (req: Request, res: Response): Promise<void> => {
  setNoIndexHeaders(res);
  const parsed = z.object({ userId: uuidSchema, token: tokenSchema }).strict().safeParse(req.body);
  if (!parsed.success || !tokenIsValid(parsed.data.userId, parsed.data.token)) {
    res.status(400).send(htmlPage("Lien invalide", "Ce lien de désinscription est invalide ou a expiré."));
    return;
  }

  const [user] = await db.select({ id: usersTable.id })
    .from(usersTable)
    .where(eq(usersTable.id, parsed.data.userId))
    .limit(1);
  if (user) await unsubscribeFromAmoinMarketing(user.id);
  res.send(htmlPage("Désabonnement confirmé", "Vous ne recevrez plus les campagnes promotionnelles d’Amoin."));
});

const adminRouter = Router();
adminRouter.use("/admin", requireAdminJwt);

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (req.adminPayload) { next(); return; }
  if (!req.user) { res.status(401).json({ error: "Authentification requise" }); return; }
  if (!req.user.isAdmin) { res.status(403).json({ error: "Accès réservé aux administrateurs" }); return; }
  next();
}

async function getConfigValues(): Promise<{
  enabled: boolean;
  paymentFollowupsEnabled: boolean;
  paymentFollowupHours: number;
  monthlyCampaignsEnabled: boolean;
  monthlyDailyLimit: number;
  monthlyTopic: string;
  groqModel: string;
}> {
  const rows = await db.select().from(systemSettingsTable).where(inArray(systemSettingsTable.key, [
    AMOIN_SETTING_KEYS.enabled,
    AMOIN_SETTING_KEYS.paymentFollowupsEnabled,
    AMOIN_SETTING_KEYS.paymentFollowupHours,
    AMOIN_SETTING_KEYS.monthlyCampaignsEnabled,
    AMOIN_SETTING_KEYS.monthlyDailyLimit,
    AMOIN_SETTING_KEYS.monthlyTopic,
    AMOIN_SETTING_KEYS.groqModel,
  ]));
  const values = new Map(rows.map(row => [row.key, row.value]));
  const intSetting = (key: string, fallback: number) => {
    const value = Number(values.get(key));
    return Number.isInteger(value) && value > 0 ? value : fallback;
  };

  return {
    enabled: values.get(AMOIN_SETTING_KEYS.enabled) === "true",
    paymentFollowupsEnabled: values.get(AMOIN_SETTING_KEYS.paymentFollowupsEnabled) !== "false",
    paymentFollowupHours: intSetting(AMOIN_SETTING_KEYS.paymentFollowupHours, AMOIN_DEFAULTS.paymentFollowupHours),
    monthlyCampaignsEnabled: values.get(AMOIN_SETTING_KEYS.monthlyCampaignsEnabled) === "true",
    monthlyDailyLimit: Math.min(intSetting(AMOIN_SETTING_KEYS.monthlyDailyLimit, AMOIN_DEFAULTS.monthlyDailyLimit), 500),
    monthlyTopic: (values.get(AMOIN_SETTING_KEYS.monthlyTopic) ?? AMOIN_DEFAULTS.monthlyTopic).slice(0, 500),
    groqModel: (values.get(AMOIN_SETTING_KEYS.groqModel) ?? AMOIN_DEFAULTS.groqModel).slice(0, 100),
  };
}

adminRouter.get("/admin/amoin", requireAdmin, async (_req, res): Promise<void> => {
  const config = await getConfigValues();
  const [readiness, stats, lastCampaignMonth] = await Promise.all([
    getAmoinReadiness(),
    getAmoinStats(config.paymentFollowupHours, config.monthlyDailyLimit),
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.lastCampaignMonth))
      .limit(1),
  ]);
  res.json({
    config,
    readiness,
    stats,
    lastCampaignMonth: lastCampaignMonth[0]?.value ?? null,
  });
});

adminRouter.get("/admin/amoin/followups", requireAdmin, async (req: Request, res: Response): Promise<void> => {
  const parsed = AmoinFollowupsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Paramètres d’historique invalides." });
    return;
  }

  const { limit, offset } = parsed.data;
  const where = and(
    sql`${emailQueueTable.metadata}->>'source' = 'amoin'`,
    sql`${emailQueueTable.metadata}->>'type' = 'amoin_payment_followup'`,
  );
  const [totalRow] = await db.select({ total: count() })
    .from(emailQueueTable)
    .where(where);
  const rows = await db.select({
    id: emailQueueTable.id,
    email: emailQueueTable.toEmail,
    subject: emailQueueTable.subject,
    status: emailQueueTable.status,
    attempts: emailQueueTable.attempts,
    createdAt: emailQueueTable.createdAt,
    sentAt: emailQueueTable.sentAt,
    nextRetryAt: emailQueueTable.nextRetryAt,
    fullName: usersTable.fullName,
    transactionId: transactionsTable.id,
    transactionStatus: transactionsTable.status,
    transactionAmount: transactionsTable.amount,
    transactionCreatedAt: transactionsTable.createdAt,
  }).from(emailQueueTable)
    .leftJoin(usersTable, sql`${usersTable.id}::text = ${emailQueueTable.metadata}->>'userId'`)
    .leftJoin(transactionsTable, sql`${transactionsTable.id}::text = ${emailQueueTable.metadata}->>'transactionId'`)
    .where(where)
    .orderBy(desc(emailQueueTable.createdAt), desc(emailQueueTable.id))
    .limit(limit)
    .offset(offset);

  const queueIds = rows.map(row => row.id);
  const attempts = queueIds.length > 0
    ? await db.select({
        queueId: emailSendLogsTable.queueId,
        attemptedAt: emailSendLogsTable.attemptedAt,
        status: emailSendLogsTable.status,
      }).from(emailSendLogsTable)
        .where(inArray(emailSendLogsTable.queueId, queueIds))
        .orderBy(desc(emailSendLogsTable.attemptedAt), desc(emailSendLogsTable.id))
    : [];
  const latestAttemptByQueue = new Map<string, typeof attempts[number]>();
  for (const attempt of attempts) {
    if (attempt.queueId && !latestAttemptByQueue.has(attempt.queueId)) {
      latestAttemptByQueue.set(attempt.queueId, attempt);
    }
  }

  const total = Number(totalRow?.total ?? 0);
  res.json({
    followups: rows.map(row => ({
      ...row,
      latestAttempt: latestAttemptByQueue.get(row.id) ?? null,
    })),
    total,
    limit,
    offset,
    hasMore: offset + rows.length < total,
  });
});

adminRouter.put("/admin/amoin", requireAdmin, async (req: Request, res: Response): Promise<void> => {
  const parsed = AmoinConfigBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Configuration Amoin invalide." });
    return;
  }
  const { groqApiKey: submittedGroqApiKey, ...config } = parsed.data;
  const groqApiKey = submittedGroqApiKey?.trim() ?? "";
  if (config.enabled) {
    const readiness = await getAmoinReadiness();
    const blockReason = amoinActivationBlockReason({
      enabled: config.enabled,
      encryptionConfigured: readiness.encryptionConfigured,
      groqKeyConfigured: readiness.groqKeyConfigured || Boolean(groqApiKey),
      groqModelConfigured: Boolean(config.groqModel.trim()),
      emailConfigured: readiness.emailConfigured,
    });
    if (blockReason === "encryption") {
      res.status(409).json({ error: "Configurez ENCRYPTION_KEY dans les environnements qui partagent la base avant d’activer Amoin." });
      return;
    }
    if (blockReason === "groq") {
      res.status(409).json({ error: "Configurez le token et le modèle Groq d’Amoin dans ce panneau." });
      return;
    }
    if (blockReason === "email") {
      res.status(409).json({ error: "Activez d’abord un fournisseur e-mail dans Administration → Fournisseurs e-mail." });
      return;
    }
  }

  const rows: Array<[string, string, string]> = [
    [AMOIN_SETTING_KEYS.enabled, String(config.enabled), "Agent Amoin activé"],
    [AMOIN_SETTING_KEYS.paymentFollowupsEnabled, String(config.paymentFollowupsEnabled), "Relances automatiques de recharge"],
    [AMOIN_SETTING_KEYS.paymentFollowupHours, String(config.paymentFollowupHours), "Délai avant relance d'une recharge en attente"],
    [AMOIN_SETTING_KEYS.monthlyCampaignsEnabled, String(config.monthlyCampaignsEnabled), "Campagnes mensuelles Amoin"],
    [AMOIN_SETTING_KEYS.monthlyDailyLimit, String(config.monthlyDailyLimit), "Nombre maximum de destinataires Amoin par jour"],
    [AMOIN_SETTING_KEYS.monthlyTopic, config.monthlyTopic, "Thème de la campagne mensuelle Amoin"],
    [AMOIN_SETTING_KEYS.groqModel, config.groqModel.trim(), "Modèle Groq propre à Amoin"],
  ];

  if (groqApiKey) {
    if (!process.env["ENCRYPTION_KEY"]) {
      res.status(409).json({ error: "Configurez ENCRYPTION_KEY dans les environnements qui partagent la base avant d’enregistrer la clé Groq." });
      return;
    }
    rows.push(
      [AMOIN_SETTING_KEYS.groqApiKeyEncrypted, encrypt(groqApiKey), "Clé Groq Amoin chiffrée"],
      [AMOIN_SETTING_KEYS.groqApiKeyMasked, maskApiKey(groqApiKey), "Clé Groq Amoin masquée"],
    );
  }

  await db.transaction(async tx => {
    for (const [key, value, description] of rows) {
      await tx.insert(systemSettingsTable).values({ key, value, description })
        .onConflictDoUpdate({
          target: systemSettingsTable.key,
          set: { value, description, updatedAt: new Date() },
        });
    }
  });
  res.json({ success: true, config, readiness: await getAmoinReadiness() });
});

router.use(adminRouter);

export default router;
