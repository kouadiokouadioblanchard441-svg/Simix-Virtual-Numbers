import { createHmac } from "node:crypto";
import { and, asc, count, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  db,
  pool,
  emailCampaignsTable,
  emailLogsTable,
  emailMarketingPreferencesTable,
  emailProvidersTable,
  emailQueueTable,
  emailSendLogsTable,
  systemSettingsTable,
  transactionsTable,
  usersTable,
} from "@workspace/db";
import { logger } from "./logger";
import { getAppUrl } from "./app-url";
import { getFromEmail } from "./email-from";
import { emailService } from "./email-service";
import { decrypt } from "./email-router/crypto";
import { normalizeCampaignRecipientEmail } from "./email-campaign-recipients";
import { refreshCampaignProgress } from "./email-router/manager";
import { shouldRunAmoinCycle } from "./amoin-control";
import { AMOIN_GROQ_MODEL_IDS } from "./amoin-models";
import { generateAmoinDraft } from "./amoin-copywriter";
import {
  appendAmoinCatalogExamples,
  campaignMonthKey,
  campaignRecipientIdempotencyKey,
  classifyPaymentFollowup,
  missingAmoinRecipientIds,
  paymentFollowupIdempotencyKey,
  requiredAmoinDailyCapacity,
  remainingCampaignDailyAllowance,
} from "./amoin-policy";

export const AMOIN_DEFAULTS = {
  enabled: false,
  paymentFollowupsEnabled: true,
  paymentFollowupHours: 3,
  monthlyCampaignsEnabled: false,
  monthlyDailyLimit: 10,
  groqModel: AMOIN_GROQ_MODEL_IDS[0],
} as const;

export const AMOIN_SETTING_KEYS = {
  enabled: "amoin_enabled",
  paymentFollowupsEnabled: "amoin_payment_followups_enabled",
  paymentFollowupHours: "amoin_payment_followup_hours",
  monthlyCampaignsEnabled: "amoin_monthly_campaigns_enabled",
  monthlyDailyLimit: "amoin_monthly_daily_limit",
  groqModel: "amoin_groq_model",
  groqApiKeyEncrypted: "amoin_groq_api_key_enc",
  groqApiKeyMasked: "amoin_groq_api_key_masked",
  lastCampaignMonth: "amoin_last_monthly_campaign_month",
  lastCampaignAttempt: "amoin_last_monthly_campaign_attempt_at",
  lastMonthlyRosterSync: "amoin_last_monthly_roster_sync_at",
} as const;

type AmoinDraft = { subject: string; body: string };

type WorkerConfig = {
  enabled: boolean;
  paymentFollowupsEnabled: boolean;
  paymentFollowupHours: number;
  monthlyCampaignsEnabled: boolean;
  monthlyDailyLimit: number;
};

type RecipientRow = {
  id: string;
  email: string;
  fullName: string | null;
};

type AmoinCatalogExample = {
  serviceName: string;
  countryName: string;
  countryCode: string;
  price: number;
};

const AMOIN_INTRODUCTION = "Je suis Amoin, responsable des ressources humaines chez Simix.";
const AMOIN_SIGNATURE = "Amoin\nService des ressources humaines — Simix";
const MONTHLY_ROSTER_SYNC_INTERVAL_MS = 60 * 60 * 1000;

let workerTimer: ReturnType<typeof setInterval> | null = null;
let cycleRunning = false;

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === "true";
}

async function isAmoinEnabled(): Promise<boolean> {
  const [row] = await db.select({ value: systemSettingsTable.value })
    .from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.enabled))
    .limit(1);
  return shouldRunAmoinCycle(row?.value === "true");
}

async function loadSettings(): Promise<WorkerConfig> {
  const keys = [
    AMOIN_SETTING_KEYS.enabled,
    AMOIN_SETTING_KEYS.paymentFollowupsEnabled,
    AMOIN_SETTING_KEYS.paymentFollowupHours,
    AMOIN_SETTING_KEYS.monthlyCampaignsEnabled,
    AMOIN_SETTING_KEYS.monthlyDailyLimit,
  ];
  const rows = await db.select().from(systemSettingsTable).where(inArray(systemSettingsTable.key, keys));
  const values = new Map(rows.map(row => [row.key, row.value]));
  const intSetting = (key: string, fallback: number) => {
    const parsed = Number(values.get(key));
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  };

  return {
    enabled: parseBoolean(values.get(AMOIN_SETTING_KEYS.enabled), AMOIN_DEFAULTS.enabled),
    paymentFollowupsEnabled: parseBoolean(values.get(AMOIN_SETTING_KEYS.paymentFollowupsEnabled), AMOIN_DEFAULTS.paymentFollowupsEnabled),
    paymentFollowupHours: intSetting(AMOIN_SETTING_KEYS.paymentFollowupHours, AMOIN_DEFAULTS.paymentFollowupHours),
    monthlyCampaignsEnabled: parseBoolean(values.get(AMOIN_SETTING_KEYS.monthlyCampaignsEnabled), AMOIN_DEFAULTS.monthlyCampaignsEnabled),
    monthlyDailyLimit: Math.min(intSetting(AMOIN_SETTING_KEYS.monthlyDailyLimit, AMOIN_DEFAULTS.monthlyDailyLimit), 500),
  };
}

async function loadGroqConfig(): Promise<{ apiKey: string; model: string } | null> {
  if (!process.env["ENCRYPTION_KEY"]) return null;
  const [keyRow, modelRow] = await Promise.all([
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.groqApiKeyEncrypted))
      .limit(1),
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.groqModel))
      .limit(1),
  ]);
  const apiKey = decrypt(keyRow[0]?.value ?? "");
  const model = modelRow[0]?.value?.trim() ?? "";
  return apiKey && model ? { apiKey, model } : null;
}

function generateDraft(
  task: "payment_followup" | "monthly_campaign",
  context: Record<string, unknown>,
  groq: { apiKey: string; model: string },
): Promise<AmoinDraft> {
  return generateAmoinDraft(task, context, groq);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function firstNameForGreeting(value?: string | null): string {
  return value?.trim().split(/\s+/)[0]?.replace(/[\r\n<>]/g, "").slice(0, 80) ?? "";
}

function greetingFor(name?: string | null): string {
  const firstName = firstNameForGreeting(name);
  return firstName ? `Bonjour ${firstName},` : "Bonjour,";
}

async function getAmoinCampaignCatalogExamples(): Promise<AmoinCatalogExample[]> {
  const { rows } = await pool.query<{
    service_name: string;
    country_name: string;
    country_code: string;
    price: number;
  }>(`
    WITH ranked_examples AS (
      SELECT
        s.name AS service_name,
        c.name AS country_name,
        UPPER(c.code) AS country_code,
        COALESCE(sp.price, s.price, c.price)::int AS price,
        sca.available,
        c.sort_order AS country_sort_order,
        s.sort_order AS service_sort_order,
        ROW_NUMBER() OVER (
          PARTITION BY UPPER(c.code)
          ORDER BY sca.available DESC, s.sort_order ASC, s.name ASC
        ) AS country_rank
      FROM service_country_availability sca
      INNER JOIN services s ON LOWER(s.slug) = LOWER(sca.service_slug)
      INNER JOIN countries c ON UPPER(c.code) = UPPER(sca.country_code)
      LEFT JOIN service_prices sp
        ON LOWER(sp.country_code) = LOWER(c.code)
       AND LOWER(sp.service_slug) = LOWER(s.slug)
      WHERE s.enabled = TRUE
        AND s.sort_order <= 180
        AND c.enabled = TRUE
        AND c.numbers_enabled = TRUE
        AND sca.available > 0
        AND (sp.id IS NULL OR sp.enabled = TRUE)
        AND COALESCE(sp.price, s.price, c.price) > 0
    )
    SELECT service_name, country_name, country_code, price
    FROM ranked_examples
    WHERE country_rank = 1
    ORDER BY available DESC, country_sort_order ASC, service_sort_order ASC
    LIMIT 12
  `);

  return rows.map(row => ({
    serviceName: row.service_name,
    countryName: row.country_name,
    countryCode: row.country_code,
    price: Number(row.price),
  }));
}

function buildAmoinEmailHtml(input: {
  subject: string;
  body: string;
  firstName?: string | null;
  unsubscribeUrl?: string;
}): string {
  const appUrl = getAppUrl();
  const safeSubject = escapeHtml(input.subject);
  const firstName = firstNameForGreeting(input.firstName);
  const greeting = firstName ? `Bonjour ${escapeHtml(firstName)},` : "Bonjour,";
  const safeBody = escapeHtml(input.body).replace(/\r?\n/g, "<br>");
  const unsubscribe = input.unsubscribeUrl
    ? `<p style="margin:22px 0 0;font-size:12px;line-height:1.5;color:#777;">Vous pouvez vous désabonner des e-mails promotionnels <a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#6d28d9;">ici</a>.</p>`
    : "";

  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeSubject} — Simix</title></head><body style="margin:0;background:#f4f4f7;color:#222;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;background:#f4f4f7"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:14px"><tr><td style="padding:24px 28px;border-bottom:1px solid #eee"><a href="${escapeHtml(appUrl)}" style="color:#6d28d9;text-decoration:none;font-weight:700">Simix</a></td></tr><tr><td style="padding:30px 28px"><h1 style="font-size:24px;line-height:1.3;margin:0 0 20px;color:#17171c">${safeSubject}</h1><p style="margin:0 0 16px">${greeting}</p><p style="margin:0 0 16px">${AMOIN_INTRODUCTION}</p><div style="font-size:16px;line-height:1.65">${safeBody}</div>${unsubscribe}<p style="margin:26px 0 0;color:#555;white-space:pre-line">${AMOIN_SIGNATURE}</p></td></tr></table></td></tr></table></body></html>`;
}

export type AmoinTestStage = "configuration" | "groq" | "catalog" | "email";

export class AmoinTestFailure extends Error {
  constructor(
    readonly stage: AmoinTestStage,
    readonly code: string,
    readonly model: string | null = null,
  ) {
    super(code);
    this.name = "AmoinTestFailure";
  }
}

const SAFE_GROQ_TEST_ERRORS = new Set([
  "provider_auth_rejected",
  "provider_rate_limited",
  "provider_request_rejected",
  "provider_model_unavailable",
  "provider_model_rejected",
  "provider_json_mode_rejected",
  "provider_messages_rejected",
  "provider_server_error",
  "provider_timeout",
  "provider_network_error",
  "provider_response_read_failed",
  "invalid_provider_response",
  "invalid_draft",
  "empty_draft",
  "unverified_campaign_price",
  "provider_not_configured",
]);

export function safeAmoinTestError(error: unknown): { stage: AmoinTestStage; code: string; model: string | null } {
  if (error instanceof AmoinTestFailure) return { stage: error.stage, code: error.code, model: error.model };
  const message = error instanceof Error ? error.message : "";
  if (SAFE_GROQ_TEST_ERRORS.has(message)) return { stage: "groq", code: message, model: null };
  if (/^provider_http_\d{3}$/.test(message)) return { stage: "groq", code: message, model: null };
  return { stage: "configuration", code: "test_internal_error", model: null };
}

export type AmoinTestDeliveryResult = {
  status: "sent" | "queued" | "failed";
  stage: "email";
  errorCode: string | null;
  model: string;
  provider: string | null;
  emailQueueId: string | null;
  subject: string;
};

/**
 * Generate one real Amoin campaign-style email and send it only to the
 * administrator-provided test address. This does not enable Amoin or touch
 * customer campaign recipients.
 */
export async function runAmoinTestDelivery(
  recipientEmail: string,
  testRunId: string,
): Promise<AmoinTestDeliveryResult> {
  let groq: { apiKey: string; model: string } | null;
  try {
    groq = await loadGroqConfig();
  } catch {
    throw new AmoinTestFailure("configuration", "groq_config_unreadable");
  }
  if (!groq) throw new AmoinTestFailure("configuration", "groq_not_configured");

  let draft: AmoinDraft;
  try {
    draft = await generateDraft("monthly_campaign", {
      month: new Date().toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" }),
    }, groq);
  } catch (error) {
    const safeFailure = safeAmoinTestError(error);
    throw new AmoinTestFailure("groq", safeFailure.code, groq.model);
  }

  let campaignBody: string;
  try {
    campaignBody = appendAmoinCatalogExamples(draft.body, await getAmoinCampaignCatalogExamples());
  } catch {
    throw new AmoinTestFailure("catalog", "catalog_examples_unavailable");
  }

  const subject = `[Test Amoin] ${draft.subject}`.slice(0, 140);
  const body = [
    "MESSAGE DE TEST — cet e-mail vérifie la configuration d’Amoin et n’est pas une campagne destinée aux clients.",
    "",
    campaignBody,
  ].join("\n");
  let from: string;
  try {
    from = await getFromEmail();
  } catch {
    throw new AmoinTestFailure("email", "sender_unavailable");
  }

  try {
    const result = await emailService.send({
      from,
      to: recipientEmail,
      subject,
      html: buildAmoinEmailHtml({ subject, body, firstName: "Administrateur" }),
      text: `${greetingFor("Administrateur")}\n\n${AMOIN_INTRODUCTION}\n\n${body}\n\n${AMOIN_SIGNATURE}`,
      idempotencyKey: `amoin-test-${testRunId}`,
      metadata: {
        source: "amoin_test",
        type: "amoin_test",
        testRunId,
        model: groq.model,
      },
    });

    if (result.success) {
      return {
        status: "sent",
        stage: "email",
        errorCode: null,
        model: groq.model,
        provider: result.provider ?? null,
        emailQueueId: result.queueId ?? null,
        subject,
      };
    }
    return {
      status: result.queued ? "queued" : "failed",
      stage: "email",
      errorCode: result.queued ? "email_waiting_for_retry" : "email_delivery_failed",
      model: groq.model,
      provider: result.provider ?? null,
      emailQueueId: result.queueId ?? null,
      subject,
    };
  } catch {
    throw new AmoinTestFailure("email", "email_send_failed");
  }
}

function createUnsubscribeToken(userId: string): string {
  const secret = process.env["SESSION_SECRET"];
  if (!secret) throw new Error("amoin_unsubscribe_signing_unavailable");
  // Domain-separate the signing input from session and other token uses.
  return createHmac("sha256", secret).update(`simix:amoin:unsubscribe:${userId}`).digest("hex");
}

function getUnsubscribeUrl(userId: string): string {
  const token = createUnsubscribeToken(userId);
  const url = new URL("/api/amoin/unsubscribe", getAppUrl());
  url.searchParams.set("userId", userId);
  url.searchParams.set("token", token);
  return url.toString();
}

async function hasQueuedEmail(idempotencyKey: string): Promise<boolean> {
  const [existing] = await db
    .select({ id: emailQueueTable.id })
    .from(emailQueueTable)
    .where(eq(emailQueueTable.idempotencyKey, idempotencyKey))
    .limit(1);
  return !!existing;
}

async function processPaymentFollowups(config: WorkerConfig, groq: { apiKey: string; model: string }): Promise<void> {
  const now = new Date();
  const pendingBefore = new Date(now.getTime() - config.paymentFollowupHours * 60 * 60 * 1000);
  const failedAfter = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const candidates = await db
    .select({
      transactionId: transactionsTable.id,
      userId: usersTable.id,
      fullName: usersTable.fullName,
      email: usersTable.email,
      status: transactionsTable.status,
      createdAt: transactionsTable.createdAt,
    })
    .from(transactionsTable)
    .innerJoin(usersTable, eq(transactionsTable.userId, usersTable.id))
    .where(and(
      eq(transactionsTable.type, "recharge"),
      ne(usersTable.status, "Bloqué"),
      isNotNull(usersTable.email),
      gte(transactionsTable.createdAt, failedAfter),
      or(
        eq(transactionsTable.status, "failed"),
        and(eq(transactionsTable.status, "pending"), lte(transactionsTable.createdAt, pendingBefore)),
      ),
    ))
    .orderBy(asc(transactionsTable.createdAt))
    .limit(50);

  for (const candidate of candidates) {
    if (!await isAmoinEnabled()) return;
    const email = normalizeCampaignRecipientEmail(candidate.email);
    if (!email) continue;
    const idempotencyKey = paymentFollowupIdempotencyKey(candidate.transactionId);
    if (await hasQueuedEmail(idempotencyKey)) continue;

    const [current] = await db
      .select({
        status: transactionsTable.status,
        createdAt: transactionsTable.createdAt,
        email: usersTable.email,
        fullName: usersTable.fullName,
        userStatus: usersTable.status,
      })
      .from(transactionsTable)
      .innerJoin(usersTable, eq(transactionsTable.userId, usersTable.id))
      .where(eq(transactionsTable.id, candidate.transactionId))
      .limit(1);
    if (!current || current.userStatus === "Bloqué" || current.status === "completed") continue;

    const paymentStatus = classifyPaymentFollowup(
      current.status,
      current.createdAt,
      new Date(),
      config.paymentFollowupHours,
    );
    if (!paymentStatus) continue;
    const currentEmail = normalizeCampaignRecipientEmail(current.email);
    if (!currentEmail) continue;

    try {
      const draft = await generateDraft("payment_followup", {
        payment_status: paymentStatus,
      }, groq);
      if (!await isAmoinEnabled()) return;
      await emailService.send({
        from: await getFromEmail(),
        to: currentEmail,
        subject: draft.subject,
        html: buildAmoinEmailHtml({ subject: draft.subject, body: draft.body, firstName: current.fullName }),
        text: `${greetingFor(current.fullName)}\n\n${AMOIN_INTRODUCTION}\n\n${draft.body}\n\n${AMOIN_SIGNATURE}`,
        idempotencyKey,
        metadata: {
          source: "amoin",
          type: "amoin_payment_followup",
          transactionId: candidate.transactionId,
          userId: candidate.userId,
        },
      });
      logger.info({ transactionId: candidate.transactionId }, "[amoin] Payment follow-up queued");
    } catch (error) {
      logger.warn({ transactionId: candidate.transactionId, reason: error instanceof Error ? error.message : "unknown" }, "[amoin] Payment follow-up skipped");
    }
  }
}

async function createMonthlyCampaignIfDue(config: WorkerConfig, groq: { apiKey: string; model: string }): Promise<void> {
  if (!config.monthlyCampaignsEnabled || !await isAmoinEnabled()) return;
  const now = new Date();
  const monthKey = campaignMonthKey(now);
  const [monthSetting] = await db
    .select({ value: systemSettingsTable.value })
    .from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.lastCampaignMonth))
    .limit(1);
  if (monthSetting?.value === monthKey) return;

  const [attemptSetting] = await db
    .select({ value: systemSettingsTable.value })
    .from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.lastCampaignAttempt))
    .limit(1);
  const lastAttempt = attemptSetting?.value ? Date.parse(attemptSetting.value) : 0;
  if (Number.isFinite(lastAttempt) && Date.now() - lastAttempt < 60 * 60 * 1000) return;
  await db.insert(systemSettingsTable).values({
    key: AMOIN_SETTING_KEYS.lastCampaignAttempt,
    value: now.toISOString(),
    description: "Dernière tentative de génération de campagne Amoin",
  }).onConflictDoUpdate({
    target: systemSettingsTable.key,
    set: { value: now.toISOString(), updatedAt: now },
  });

  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const existing = await db
    .select({ id: emailCampaignsTable.id })
    .from(emailCampaignsTable)
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      gte(emailCampaignsTable.createdAt, monthStart),
      lt(emailCampaignsTable.createdAt, nextMonth),
    ))
    .limit(1);
  if (existing.length > 0) {
    await db.insert(systemSettingsTable).values({
      key: AMOIN_SETTING_KEYS.lastCampaignMonth,
      value: monthKey,
      description: "Dernier mois de campagne Amoin créé",
    }).onConflictDoUpdate({
      target: systemSettingsTable.key,
      set: { value: monthKey, updatedAt: now },
    });
    return;
  }

  const draft = await generateDraft("monthly_campaign", {
    month: now.toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" }),
  }, groq);
  if (!await isAmoinEnabled()) return;

  const catalogExamples = await getAmoinCampaignCatalogExamples();
  const campaignBody = appendAmoinCatalogExamples(draft.body, catalogExamples);
  const users = await db
    .select({ id: usersTable.id, email: usersTable.email, fullName: usersTable.fullName })
    .from(usersTable)
    .leftJoin(emailMarketingPreferencesTable, eq(emailMarketingPreferencesTable.userId, usersTable.id))
    .where(and(
      ne(usersTable.status, "Bloqué"),
      isNotNull(usersTable.email),
      isNull(emailMarketingPreferencesTable.unsubscribedAt),
    ))
    .orderBy(asc(usersTable.createdAt), asc(usersTable.id));
  const recipients: RecipientRow[] = users.flatMap(user => {
    const email = normalizeCampaignRecipientEmail(user.email);
    return email ? [{ id: user.id, email, fullName: user.fullName }] : [];
  });
  if (!await isAmoinEnabled()) return;
  const from = await getFromEmail();
  const htmlContent = buildAmoinEmailHtml({ subject: draft.subject, body: campaignBody });
  const createdAt = new Date();

  await db.transaction(async tx => {
    const [campaign] = await tx.insert(emailCampaignsTable).values({
      subject: draft.subject,
      htmlContent,
      textContent: campaignBody,
      templateType: "amoin_monthly",
      recipientsType: "all",
      status: recipients.length > 0 ? "pending" : "sent",
      totalRecipients: recipients.length,
      sentCount: 0,
      failedCount: 0,
      sentAt: recipients.length > 0 ? null : createdAt,
      createdAt,
      updatedAt: createdAt,
    }).returning({ id: emailCampaignsTable.id });
    if (!campaign) throw new Error("amoin_campaign_insert_failed");

    for (let index = 0; index < recipients.length; index += 200) {
      const batch = recipients.slice(index, index + 200);
      await tx.insert(emailLogsTable).values(batch.map(recipient => ({
        campaignId: campaign.id,
        userId: recipient.id,
        email: recipient.email,
        status: "pending",
      })));
    }

    await tx.insert(systemSettingsTable).values({
      key: AMOIN_SETTING_KEYS.lastCampaignMonth,
      value: monthKey,
      description: "Dernier mois de campagne Amoin créé",
    }).onConflictDoUpdate({
      target: systemSettingsTable.key,
      set: { value: monthKey, updatedAt: createdAt },
    });
  });
  logger.info({ monthKey, recipientCount: recipients.length }, "[amoin] Monthly campaign created");
}

async function syncMonthlyCampaignRecipients(
  campaign: typeof emailCampaignsTable.$inferSelect,
): Promise<void> {
  const nextMonth = new Date(Date.UTC(
    campaign.createdAt.getUTCFullYear(),
    campaign.createdAt.getUTCMonth() + 1,
    1,
  ));
  const users = await db
    .select({ id: usersTable.id, email: usersTable.email, fullName: usersTable.fullName })
    .from(usersTable)
    .leftJoin(emailMarketingPreferencesTable, eq(emailMarketingPreferencesTable.userId, usersTable.id))
    .where(and(
      ne(usersTable.status, "Bloqué"),
      isNotNull(usersTable.email),
      isNull(emailMarketingPreferencesTable.unsubscribedAt),
      lt(usersTable.createdAt, nextMonth),
    ))
    .orderBy(asc(usersTable.createdAt), asc(usersTable.id));
  const recipients: RecipientRow[] = users.flatMap(user => {
    const email = normalizeCampaignRecipientEmail(user.email);
    return email ? [{ id: user.id, email, fullName: user.fullName }] : [];
  });

  const existingLogs = await db.select({
    id: emailLogsTable.id,
    userId: emailLogsTable.userId,
    status: emailLogsTable.status,
    error: emailLogsTable.error,
  }).from(emailLogsTable).where(eq(emailLogsTable.campaignId, campaign.id));
  const existingUserIds = new Set(existingLogs.flatMap(row => row.userId ? [row.userId] : []));
  const missingRecipients = missingAmoinRecipientIds(recipients, existingUserIds);
  for (let index = 0; index < missingRecipients.length; index += 200) {
    const batch = missingRecipients.slice(index, index + 200);
    await db.insert(emailLogsTable).values(batch.map(recipient => ({
      campaignId: campaign.id,
      userId: recipient.id,
      email: recipient.email,
      status: "pending",
    }))).onConflictDoNothing();
  }

  const eligibleIds = new Set(recipients.map(recipient => recipient.id));
  const recoverableLogIds = existingLogs
    .filter(row => row.status === "failed"
      && !!row.userId
      && eligibleIds.has(row.userId)
      && ["Destinataire désinscrit avant l’envoi", "Adresse e-mail indisponible", "Utilisateur bloqué avant l’envoi"].includes(row.error ?? ""))
    .map(row => row.id);
  if (recoverableLogIds.length > 0) {
    await db.update(emailLogsTable)
      .set({ status: "pending", error: null, sentAt: null })
      .where(inArray(emailLogsTable.id, recoverableLogIds));
  }

  if (missingRecipients.length > 0 || recoverableLogIds.length > 0) {
    await refreshCampaignProgress(campaign.id);
    logger.info({
      campaignId: campaign.id,
      month: campaignMonthKey(campaign.createdAt),
      addedRecipients: missingRecipients.length,
      restoredRecipients: recoverableLogIds.length,
    }, "[amoin] Monthly recipient roster synchronized");
  }
}

async function syncRecentMonthlyCampaignRecipients(): Promise<void> {
  if (!await isAmoinEnabled()) return;
  const now = new Date();
  const [syncRow] = await db.select({ value: systemSettingsTable.value })
    .from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.lastMonthlyRosterSync))
    .limit(1);
  const lastSync = syncRow?.value ? Date.parse(syncRow.value) : 0;
  const lastSyncMonth = Number.isFinite(lastSync) ? campaignMonthKey(new Date(lastSync)) : "";
  if (
    Number.isFinite(lastSync)
    && lastSyncMonth === campaignMonthKey(now)
    && now.getTime() - lastSync < MONTHLY_ROSTER_SYNC_INTERVAL_MS
  ) return;

  const previousMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const campaigns = await db.select().from(emailCampaignsTable)
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      gte(emailCampaignsTable.createdAt, previousMonthStart),
      lt(emailCampaignsTable.createdAt, nextMonth),
    ))
    .orderBy(asc(emailCampaignsTable.createdAt));
  for (const campaign of campaigns) {
    if (!await isAmoinEnabled()) return;
    await syncMonthlyCampaignRecipients(campaign);
  }

  await db.insert(systemSettingsTable).values({
    key: AMOIN_SETTING_KEYS.lastMonthlyRosterSync,
    value: now.toISOString(),
    description: "Dernière synchronisation des destinataires mensuels Amoin",
  }).onConflictDoUpdate({
    target: systemSettingsTable.key,
    set: { value: now.toISOString(), updatedAt: now },
  });
}

async function dispatchMonthlyCampaignBatch(config: WorkerConfig): Promise<void> {
  if (!await isAmoinEnabled()) return;
  await syncRecentMonthlyCampaignRecipients();
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [campaign] = await db
    .select()
    .from(emailCampaignsTable)
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      inArray(emailCampaignsTable.status, ["pending", "sending"]),
    ))
    .orderBy(asc(emailCampaignsTable.createdAt))
    .limit(1);
  if (!campaign) return;

  const [queuedTodayRow] = await db
    .select({ total: count() })
    .from(emailQueueTable)
    .where(and(
      gte(emailQueueTable.createdAt, dayStart),
      sql`${emailQueueTable.metadata}->>'source' = 'amoin'`,
      sql`${emailQueueTable.metadata}->>'type' = 'admin_campaign'`,
    ));
  const [retriedEarlierRow] = await db
    .select({ total: sql<number>`count(distinct ${emailSendLogsTable.queueId})::int` })
    .from(emailSendLogsTable)
    .innerJoin(emailQueueTable, eq(emailSendLogsTable.queueId, emailQueueTable.id))
    .where(and(
      gte(emailSendLogsTable.attemptedAt, dayStart),
      lt(emailQueueTable.createdAt, dayStart),
      sql`${emailQueueTable.metadata}->>'source' = 'amoin'`,
      sql`${emailQueueTable.metadata}->>'type' = 'admin_campaign'`,
    ));
  const sentOrQueuedToday = Number(queuedTodayRow?.total ?? 0) + Number(retriedEarlierRow?.total ?? 0);
  const remaining = remainingCampaignDailyAllowance(config.monthlyDailyLimit, sentOrQueuedToday);
  if (remaining === 0) return;

  const pendingLogs = await db
    .select({
      logId: emailLogsTable.id,
      userId: emailLogsTable.userId,
      email: emailLogsTable.email,
      fullName: usersTable.fullName,
      currentEmail: usersTable.email,
      userStatus: usersTable.status,
      unsubscribedAt: emailMarketingPreferencesTable.unsubscribedAt,
    })
    .from(emailLogsTable)
    .leftJoin(usersTable, eq(emailLogsTable.userId, usersTable.id))
    .leftJoin(emailMarketingPreferencesTable, eq(emailMarketingPreferencesTable.userId, emailLogsTable.userId))
    .where(and(
      eq(emailLogsTable.campaignId, campaign.id),
      eq(emailLogsTable.status, "pending"),
      sql`NOT EXISTS (
        SELECT 1
        FROM email_logs AS sent_monthly_log
        INNER JOIN email_campaigns AS sent_monthly_campaign
          ON sent_monthly_campaign.id = sent_monthly_log.campaign_id
        WHERE sent_monthly_log.user_id = ${emailLogsTable.userId}
          AND sent_monthly_log.status = 'sent'
          AND sent_monthly_log.sent_at >= ${monthStart}
          AND sent_monthly_campaign.template_type = 'amoin_monthly'
      )`,
    ))
    .orderBy(asc(emailLogsTable.createdAt))
    .limit(Math.min(remaining * 5, 1000));

  const candidates: Array<typeof pendingLogs[number]> = [];
  for (const row of pendingLogs) {
    const exclusionReason = row.unsubscribedAt
      ? "Destinataire désinscrit avant l’envoi"
      : !row.userId
        ? "Compte utilisateur indisponible"
        : row.userStatus === "Bloqué"
          ? "Utilisateur bloqué avant l’envoi"
          : !normalizeCampaignRecipientEmail(row.currentEmail)
            ? "Adresse e-mail indisponible"
            : null;
    if (exclusionReason) {
      await db.update(emailLogsTable)
        .set({
          status: "failed",
          error: exclusionReason,
        })
        .where(eq(emailLogsTable.id, row.logId));
      continue;
    }
    candidates.push(row);
  }

  const idempotencyKeys = candidates.flatMap(row => row.userId ? [campaignRecipientIdempotencyKey(campaign.id, row.userId)] : []);
  const existingQueueRows = idempotencyKeys.length
    ? await db.select({
        idempotencyKey: emailQueueTable.idempotencyKey,
        status: emailQueueTable.status,
        nextRetryAt: emailQueueTable.nextRetryAt,
        sentAt: emailQueueTable.sentAt,
        error: emailQueueTable.error,
      })
      .from(emailQueueTable)
      .where(inArray(emailQueueTable.idempotencyKey, idempotencyKeys))
    : [];

  const queueByKey = new Map(existingQueueRows.map(row => [row.idempotencyKey, row]));
  const newRecipients: typeof candidates = [];
  const dueRetries: typeof candidates = [];
  for (const row of candidates) {
    const userId = row.userId!;
    const queueItem = queueByKey.get(campaignRecipientIdempotencyKey(campaign.id, userId));
    if (!queueItem) {
      newRecipients.push(row);
      continue;
    }
    if (queueItem.status === "sent") {
      await db.update(emailLogsTable)
        .set({ status: "sent", sentAt: queueItem.sentAt ?? new Date(), error: null })
        .where(eq(emailLogsTable.id, row.logId));
      continue;
    }
    if (queueItem.status === "failed" || queueItem.status === "cancelled") {
      await db.update(emailLogsTable)
        .set({ status: "failed", error: queueItem.error ?? "L’envoi a échoué" })
        .where(eq(emailLogsTable.id, row.logId));
      continue;
    }
    if (
      queueItem.status === "pending"
      && (!queueItem.nextRetryAt || queueItem.nextRetryAt.getTime() <= now.getTime())
    ) {
      dueRetries.push(row);
    }
    // A row already being processed or waiting for its retry time is left
    // untouched. The Amoin worker will revisit it on a later cycle.
  }
  const toDispatch = [...dueRetries, ...newRecipients].slice(0, remaining);
  if (toDispatch.length === 0) {
    await refreshCampaignProgress(campaign.id);
    return;
  }

  const from = await getFromEmail();
  for (let index = 0; index < toDispatch.length; index += 10) {
    if (!await isAmoinEnabled()) break;
    const batch = toDispatch.slice(index, index + 10);
    await Promise.all(batch.map(async row => {
      if (!await isAmoinEnabled()) return;
      const userId = row.userId!;
      try {
        const unsubscribeUrl = getUnsubscribeUrl(userId);
        await emailService.send({
          from,
          to: row.currentEmail!,
          subject: campaign.subject,
          html: buildAmoinEmailHtml({
            subject: campaign.subject,
            body: campaign.textContent ?? "",
            firstName: row.fullName,
            unsubscribeUrl,
          }),
          text: `${greetingFor(row.fullName)}\n\n${AMOIN_INTRODUCTION}\n\n${campaign.textContent ?? ""}\n\nDésabonnement : ${unsubscribeUrl}\n\n${AMOIN_SIGNATURE}`,
          idempotencyKey: campaignRecipientIdempotencyKey(campaign.id, userId),
          metadata: { type: "admin_campaign", campaignId: campaign.id, source: "amoin", userId },
        });
      } catch (error) {
        logger.warn({ campaignId: campaign.id, userId, reason: error instanceof Error ? error.message : "unknown" }, "[amoin] Campaign recipient skipped");
      }
    }));
  }
  await refreshCampaignProgress(campaign.id);
}

async function runCycle(): Promise<void> {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    const config = await loadSettings();
    if (!shouldRunAmoinCycle(config.enabled)) return;

    const groq = await loadGroqConfig();
    if (!groq) {
      logger.warn("[amoin] Skipping this cycle: Groq key encryption or model configuration is missing");
      return;
    }
    if (config.paymentFollowupsEnabled) {
      await processPaymentFollowups(config, groq);
    }
    await createMonthlyCampaignIfDue(config, groq);
    if (config.monthlyCampaignsEnabled) {
      await dispatchMonthlyCampaignBatch(config);
    }
  } catch (error) {
    logger.error({ reason: error instanceof Error ? error.message : "unknown" }, "[amoin] Worker cycle failed");
  } finally {
    cycleRunning = false;
  }
}

export function startAmoinAgentWorker(): void {
  if (workerTimer) return;
  if (process.env["REPL_ID"] || process.env["REPLIT_DEV_DOMAIN"]) {
    logger.info("[amoin] Background sending is disabled in the Replit preview");
    return;
  }
  logger.info("[amoin] Autonomous email worker started (five-minute cycle)");
  void runCycle();
  workerTimer = setInterval(() => { void runCycle(); }, 5 * 60_000);
  workerTimer.unref?.();
}

export async function getAmoinReadiness(): Promise<{
  encryptionConfigured: boolean;
  groqConfigured: boolean;
  groqKeyConfigured: boolean;
  groqModelConfigured: boolean;
  groqApiKeyMasked: string | null;
  emailConfigured: boolean;
}> {
  const [keyRows, modelRows, maskedRows, activeProviders] = await Promise.all([
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.groqApiKeyEncrypted))
      .limit(1),
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.groqModel))
      .limit(1),
    db.select({ value: systemSettingsTable.value })
      .from(systemSettingsTable)
      .where(eq(systemSettingsTable.key, AMOIN_SETTING_KEYS.groqApiKeyMasked))
      .limit(1),
    db.select({ id: emailProvidersTable.id })
      .from(emailProvidersTable)
      .where(eq(emailProvidersTable.active, true))
      .limit(1),
  ]);
  const model = modelRows[0]?.value?.trim() ?? "";
  const apiKey = process.env["ENCRYPTION_KEY"] ? decrypt(keyRows[0]?.value ?? "") : "";
  return {
    encryptionConfigured: Boolean(process.env["ENCRYPTION_KEY"]),
    groqConfigured: Boolean(apiKey && model),
    groqKeyConfigured: Boolean(apiKey),
    groqModelConfigured: !!model,
    groqApiKeyMasked: maskedRows[0]?.value ?? null,
    emailConfigured: activeProviders.length > 0,
  };
}

export async function getAmoinStats(
  paymentFollowupHours: number = AMOIN_DEFAULTS.paymentFollowupHours,
  monthlyDailyLimit: number = AMOIN_DEFAULTS.monthlyDailyLimit,
): Promise<{
  stalePendingDeposits: number;
  failedRecentDeposits: number;
  activeCampaigns: number;
  latestCampaignAt: Date | null;
  monthlyProgress: {
    month: string;
    campaignExists: boolean;
    campaignSubject: string | null;
    sent: number;
    pending: number;
    failed: number;
    total: number;
    eligibleAccounts: number;
    pendingBacklog: number;
    daysRemaining: number;
    requiredPerDay: number;
    dailyLimit: number;
    capacitySufficient: boolean;
  };
}> {
  const cutoff = new Date(Date.now() - paymentFollowupHours * 60 * 60 * 1000);
  const failedAfter = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const daysRemaining = Math.max(1, Math.ceil((nextMonth.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
  const [pending] = await db.select({ total: count() }).from(transactionsTable).where(and(
    eq(transactionsTable.type, "recharge"),
    eq(transactionsTable.status, "pending"),
    lte(transactionsTable.createdAt, cutoff),
  ));
  const [failed] = await db.select({ total: count() }).from(transactionsTable).where(and(
    eq(transactionsTable.type, "recharge"),
    eq(transactionsTable.status, "failed"),
    gte(transactionsTable.createdAt, failedAfter),
  ));
  const [active] = await db.select({ total: count() }).from(emailCampaignsTable).where(and(
    eq(emailCampaignsTable.templateType, "amoin_monthly"),
    inArray(emailCampaignsTable.status, ["pending", "sending"]),
  ));
  const [latest] = await db.select({ at: emailCampaignsTable.createdAt }).from(emailCampaignsTable)
    .where(eq(emailCampaignsTable.templateType, "amoin_monthly"))
    .orderBy(sql`${emailCampaignsTable.createdAt} DESC`)
    .limit(1);
  const [monthCampaign] = await db.select({
    id: emailCampaignsTable.id,
    subject: emailCampaignsTable.subject,
  }).from(emailCampaignsTable)
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      gte(emailCampaignsTable.createdAt, monthStart),
      lt(emailCampaignsTable.createdAt, nextMonth),
    ))
    .orderBy(sql`${emailCampaignsTable.createdAt} DESC`)
    .limit(1);
  const [eligible] = await db.select({ total: count() }).from(usersTable)
    .leftJoin(emailMarketingPreferencesTable, eq(emailMarketingPreferencesTable.userId, usersTable.id))
    .where(and(
      ne(usersTable.status, "Bloqué"),
      isNotNull(usersTable.email),
      isNull(emailMarketingPreferencesTable.unsubscribedAt),
      lt(usersTable.createdAt, nextMonth),
    ));
  const [backlog] = await db.select({ total: count() })
    .from(emailLogsTable)
    .innerJoin(emailCampaignsTable, eq(emailLogsTable.campaignId, emailCampaignsTable.id))
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      eq(emailLogsTable.status, "pending"),
    ));
  const [sentThisMonth] = await db.select({
    total: sql<number>`count(distinct ${emailLogsTable.userId})::int`,
  }).from(emailLogsTable)
    .innerJoin(emailCampaignsTable, eq(emailLogsTable.campaignId, emailCampaignsTable.id))
    .where(and(
      eq(emailCampaignsTable.templateType, "amoin_monthly"),
      eq(emailLogsTable.status, "sent"),
      isNotNull(emailLogsTable.userId),
      gte(emailLogsTable.sentAt, monthStart),
    ));
  const monthLogStats = monthCampaign
    ? await db.select({
        status: emailLogsTable.status,
        total: count(),
      }).from(emailLogsTable)
        .where(eq(emailLogsTable.campaignId, monthCampaign.id))
        .groupBy(emailLogsTable.status)
    : [];
  const getStatusCount = (status: string) =>
    Number(monthLogStats.find(row => row.status === status)?.total ?? 0);
  const sent = Number(sentThisMonth?.total ?? 0);
  const monthPending = getStatusCount("pending");
  const failedCount = getStatusCount("failed");
  const total = monthCampaign
    ? monthLogStats.reduce((sum, row) => sum + Number(row.total), 0)
    : 0;
  const eligibleAccounts = Number(eligible?.total ?? 0);
  const pendingBacklog = Number(backlog?.total ?? 0);
  const untrackedCurrentRecipients = Math.max(0, eligibleAccounts - total);
  const requiredPerDay = requiredAmoinDailyCapacity({
    pendingBacklog,
    untrackedCurrentRecipients,
    daysRemaining,
  });

  return {
    stalePendingDeposits: Number(pending?.total ?? 0),
    failedRecentDeposits: Number(failed?.total ?? 0),
    activeCampaigns: Number(active?.total ?? 0),
    latestCampaignAt: latest?.at ?? null,
    monthlyProgress: {
      month: campaignMonthKey(now),
      campaignExists: Boolean(monthCampaign),
      campaignSubject: monthCampaign?.subject ?? null,
      sent,
      pending: monthPending,
      failed: failedCount,
      total,
      eligibleAccounts,
      pendingBacklog,
      daysRemaining,
      requiredPerDay,
      dailyLimit: monthlyDailyLimit,
      capacitySufficient: requiredPerDay <= monthlyDailyLimit,
    },
  };
}

export function getAmoinUnsubscribeToken(userId: string): string {
  return createUnsubscribeToken(userId);
}

export async function unsubscribeFromAmoinMarketing(userId: string): Promise<void> {
  const now = new Date();
  await db.insert(emailMarketingPreferencesTable).values({ userId, unsubscribedAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: emailMarketingPreferencesTable.userId,
      set: { unsubscribedAt: now, updatedAt: now },
    });
}
