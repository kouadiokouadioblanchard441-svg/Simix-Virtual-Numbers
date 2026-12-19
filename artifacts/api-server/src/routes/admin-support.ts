/**
 * Admin Support Routes — AI customer support management
 * Protected by requireAdmin middleware
 */
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { eq, desc, asc, count, and, gte, sql } from "drizzle-orm";
import {
  db,
  supportConversationsTable,
  supportMessagesTable,
  aiKnowledgeBaseTable,
  aiSupportConfigTable,
  aiProviderTokensTable,
  usersTable,
} from "@workspace/db";
import { logger } from "../lib/logger";
import { requireAdminJwt } from "../lib/admin-jwt-middleware";
import { decrypt, encrypt, maskApiKey } from "../lib/email-router/crypto";

const router: IRouter = Router();
const SupportListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  status: z.enum(["active", "takeover", "resolved"]).optional(),
  search: z.string().trim().max(120).optional(),
}).strict();
const ConversationIdParams = z.object({ id: z.string().uuid() }).strict();
const AdminReplyBody = z.object({
  content: z.string().max(10_000).optional(),
  imageData: z.string().max(7_000_000).optional(),
}).strict();
const ConversationStatusBody = z.object({
  status: z.enum(["active", "takeover", "resolved"]).optional(),
  isHumanTakeover: z.boolean().optional(),
  agentNote: z.string().max(2_000).nullable().optional(),
  priority: z.enum(["urgent", "high", "normal"]).optional(),
}).strict();
const KnowledgeBody = z.object({
  category: z.string().trim().max(80).optional(),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(50_000),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000).optional(),
}).strict();
const KnowledgeUpdateBody = KnowledgeBody.partial().strict();

/* JWT must be verified first on all admin support routes */
router.use(requireAdminJwt);

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  /* requireAdminJwt already verified the JWT — if adminPayload is set, access is granted */
  if (req.adminPayload) { next(); return; }
  /* Fallback: legacy session-based check */
  if (!req.user) { res.status(401).json({ error: "Authentication required" }); return; }
  if (!req.user.isAdmin) { res.status(403).json({ error: "Accès réservé aux administrateurs" }); return; }
  next();
}

/* ─── DEFAULT AI CONFIG SEED ─────────────────────────────── */
const DEFAULT_AI_CONFIG: Array<{ key: string; value: string; label: string; group: string }> = [
  { key: "ai_provider", value: "gemini", label: "Fournisseur IA (auto / gemini / groq / openrouter / openai)", group: "api" },
  { key: "gemini_api_key", value: process.env["GEMINI_API_KEY"] ?? "", label: "Clé API Gemini", group: "api" },
  { key: "gemini_model", value: "gemini-2.0-flash", label: "Modèle Gemini (gemini-2.0-flash / gemini-1.5-pro / gemini-1.5-flash)", group: "api" },
  { key: "groq_api_key", value: "", label: "Clé API Groq (gratuit — console.groq.com)", group: "api" },
  { key: "groq_model", value: "llama-3.3-70b-versatile", label: "Modèle Groq (llama-3.3-70b-versatile / llama-3.1-8b-instant / mixtral-8x7b-32768)", group: "api" },
  { key: "openrouter_api_key", value: "", label: "Clé API OpenRouter (modèles gratuits — openrouter.ai)", group: "api" },
  { key: "openrouter_model", value: "meta-llama/llama-3.3-70b-instruct", label: "Modèle OpenRouter", group: "api" },
  { key: "openai_api_key", value: process.env["OPENAI_API_KEY_DIRECT"] ?? process.env["OPENAI_API_KEY"] ?? "", label: "Clé API OpenAI", group: "api" },
  { key: "openai_model", value: "gpt-4o-mini", label: "Modèle OpenAI", group: "api" },
  { key: "anthropic_model", value: "claude-3-5-haiku-latest", label: "Modèle Claude par défaut", group: "api" },
  { key: "ai_name", value: "Simia", label: "Nom de l'assistante IA", group: "identite" },
  { key: "ai_display_title", value: "Support Simix", label: "Titre affiché dans le chat (ex: Support Simix)", group: "identite" },
  { key: "ai_avatar_url", value: "/support-avatar.png", label: "URL de l'avatar (image de profil du service client)", group: "identite" },
  { key: "ai_tone", value: "professional_friendly", label: "Ton (professional_friendly / formal / casual)", group: "comportement" },
  { key: "ai_language_mode", value: "auto", label: "Langue (auto / fr / en)", group: "comportement" },
  { key: "ai_greeting_fr", value: "👋 Bonjour ! Je suis Simia, votre assistante Simix. Comment puis-je vous aider aujourd'hui ? 😊", label: "Message d'accueil (FR)", group: "messages" },
  { key: "ai_greeting_en", value: "👋 Hello! I'm Simia, your Simix assistant. How can I help you today? 😊", label: "Message d'accueil (EN)", group: "messages" },
  { key: "ai_escalation_message", value: "Je vais transférer votre demande à un agent humain. Veuillez patienter ou contacter simixsupport@gmail.com", label: "Message d'escalade", group: "messages" },
  { key: "ai_offline_message", value: "Notre équipe est actuellement hors ligne. Laissez votre message et nous répondrons dès que possible.", label: "Message hors ligne", group: "messages" },
  { key: "ai_business_hours", value: "Lun-Ven 08h-18h (UTC+0)", label: "Horaires de support", group: "horaires" },
  { key: "ai_response_style", value: "concise", label: "Style de réponse (concise / detailed)", group: "comportement" },
  { key: "ai_max_tokens", value: "1024", label: "Tokens max par réponse", group: "technique" },
  { key: "ai_enabled", value: "true", label: "IA activée", group: "technique" },
  { key: "ai_image_analysis", value: "true", label: "Analyse d'images activée", group: "technique" },
  { key: "ai_quick_replies_fr", value: "Comment recharger ?|Numéro pas reçu|SMS non reçu|Mon solde|Contacter le support", label: "Réponses rapides (FR, séparées par |)", group: "messages" },
  { key: "ai_quick_replies_en", value: "How to top up?|Number not received|SMS not received|My balance|Contact support", label: "Réponses rapides (EN, séparées par |)", group: "messages" },
  { key: "company_name", value: "Simix", label: "Nom de l'entreprise", group: "entreprise" },
];

/* NOTE: company_email / company_whatsapp / company_telegram / company_phone
 * used to live here too, duplicating system_settings.support_email/support_phone/
 * support_whatsapp/social_telegram_url. That duplication caused Simia to keep
 * showing a stale phone number after it was updated in Admin → Paramètres.
 * Contact info now has a single source of truth (system_settings, edited from
 * Admin → Paramètres → Contact & Service Client) — see buildSystemPrompt()
 * in routes/support.ts, which reads it via getSetting(). Do not re-add these
 * keys here. */

/* ─── CONVERSATIONS ───────────────────────────────────────── */

router.get("/admin/support/conversations", requireAdmin, async (req, res): Promise<void> => {
  const parsed = SupportListQuery.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: "Paramètres de recherche invalides." }); return; }
  const { limit, offset, status, search } = parsed.data;

  const where = status ? eq(supportConversationsTable.status, status) : undefined;

  const rows = await db
    .select({
      id: supportConversationsTable.id,
      sessionId: supportConversationsTable.sessionId,
      status: supportConversationsTable.status,
      language: supportConversationsTable.language,
      userName: supportConversationsTable.userName,
      userEmail: supportConversationsTable.userEmail,
      isHumanTakeover: supportConversationsTable.isHumanTakeover,
      priority: supportConversationsTable.priority,
      agentNote: supportConversationsTable.agentNote,
      userId: supportConversationsTable.userId,
      createdAt: supportConversationsTable.createdAt,
      updatedAt: supportConversationsTable.updatedAt,
      userFullName: usersTable.fullName,
      userPhone: usersTable.phone,
    })
    .from(supportConversationsTable)
    .leftJoin(usersTable, eq(supportConversationsTable.userId, usersTable.id))
    .where(where)
    .orderBy(desc(supportConversationsTable.updatedAt))
    .limit(limit)
    .offset(offset);

  const [totalRow] = await db.select({ c: count() }).from(supportConversationsTable).where(where);

  res.json({ conversations: rows, total: totalRow?.c ?? 0 });
});

router.get("/admin/support/conversations/:id/messages", requireAdmin, async (req, res): Promise<void> => {
  const parsed = ConversationIdParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Identifiant invalide." }); return; }
  const { id } = parsed.data;
  const msgs = await db
    .select()
    .from(supportMessagesTable)
    .where(eq(supportMessagesTable.conversationId, id))
    .orderBy(asc(supportMessagesTable.createdAt));
  res.json({ messages: msgs });
});

router.post("/admin/support/conversations/:id/messages", requireAdmin, async (req, res): Promise<void> => {
  const parsedParams = ConversationIdParams.safeParse(req.params);
  const parsedBody = AdminReplyBody.safeParse(req.body);
  if (!parsedParams.success || !parsedBody.success) { res.status(400).json({ error: "Message ou identifiant invalide." }); return; }
  const { id } = parsedParams.data;
  const { content, imageData } = parsedBody.data;
  if (!content?.trim() && !imageData) { res.status(400).json({ error: "Message requis" }); return; }

  const [conv] = await db.select().from(supportConversationsTable).where(eq(supportConversationsTable.id, id)).limit(1);
  if (!conv) { res.status(404).json({ error: "Conversation introuvable" }); return; }

  const [msg] = await db.insert(supportMessagesTable).values({
    conversationId: id,
    role: "assistant",
    content: content?.trim() || "[Image]",
    imageData: imageData ?? null,
    sentByAdmin: true,
  }).returning();

  await db.update(supportConversationsTable)
    .set({ isHumanTakeover: true, status: "takeover", updatedAt: new Date() })
    .where(eq(supportConversationsTable.id, id));

  logger.info({ convId: id, adminId: req.user!.id }, "[admin-support] Admin replied to conversation");
  res.json({ message: msg });
});

router.put("/admin/support/conversations/:id/status", requireAdmin, async (req, res): Promise<void> => {
  const parsedParams = ConversationIdParams.safeParse(req.params);
  const parsedBody = ConversationStatusBody.safeParse(req.body);
  if (!parsedParams.success || !parsedBody.success) { res.status(400).json({ error: "Paramètres de conversation invalides." }); return; }
  const { id } = parsedParams.data;
  const { status, isHumanTakeover, agentNote, priority } = parsedBody.data;

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (status !== undefined) updates.status = status;
  if (isHumanTakeover !== undefined) updates.isHumanTakeover = isHumanTakeover;
  if (agentNote !== undefined) updates.agentNote = agentNote;
  if (priority !== undefined) updates.priority = priority;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await db.update(supportConversationsTable).set(updates as any).where(eq(supportConversationsTable.id, id));
  res.json({ success: true });
});

router.delete("/admin/support/conversations/:id", requireAdmin, async (req, res): Promise<void> => {
  const parsed = ConversationIdParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Identifiant invalide." }); return; }
  const { id } = parsed.data;
  await db.delete(supportConversationsTable).where(eq(supportConversationsTable.id, id));
  res.json({ success: true });
});

/* ─── ANALYTICS ───────────────────────────────────────────── */
router.get("/admin/support/stats", requireAdmin, async (_req, res): Promise<void> => {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [totalConvs] = await db.select({ c: count() }).from(supportConversationsTable);
  const [activeConvs] = await db.select({ c: count() }).from(supportConversationsTable).where(eq(supportConversationsTable.status, "active"));
  const [takeoverConvs] = await db.select({ c: count() }).from(supportConversationsTable).where(eq(supportConversationsTable.status, "takeover"));
  const [resolvedConvs] = await db.select({ c: count() }).from(supportConversationsTable).where(eq(supportConversationsTable.status, "resolved"));
  const [weekConvs] = await db.select({ c: count() }).from(supportConversationsTable).where(gte(supportConversationsTable.createdAt, weekAgo));
  const [dayConvs] = await db.select({ c: count() }).from(supportConversationsTable).where(gte(supportConversationsTable.createdAt, dayAgo));
  const [totalMsgs] = await db.select({ c: count() }).from(supportMessagesTable);
  const [adminMsgs] = await db.select({ c: count() }).from(supportMessagesTable).where(eq(supportMessagesTable.sentByAdmin, true));
  const [knowledgeEntries] = await db.select({ c: count() }).from(aiKnowledgeBaseTable);
  const [activeKnowledge] = await db.select({ c: count() }).from(aiKnowledgeBaseTable).where(eq(aiKnowledgeBaseTable.isActive, true));

  res.json({
    totalConversations: totalConvs?.c ?? 0,
    activeConversations: activeConvs?.c ?? 0,
    takeoverConversations: takeoverConvs?.c ?? 0,
    resolvedConversations: resolvedConvs?.c ?? 0,
    weeklyConversations: weekConvs?.c ?? 0,
    dailyConversations: dayConvs?.c ?? 0,
    totalMessages: totalMsgs?.c ?? 0,
    adminMessages: adminMsgs?.c ?? 0,
    knowledgeEntries: knowledgeEntries?.c ?? 0,
    activeKnowledgeEntries: activeKnowledge?.c ?? 0,
  });
});

/* ─── KNOWLEDGE BASE ──────────────────────────────────────── */
router.get("/admin/support/knowledge", requireAdmin, async (req, res): Promise<void> => {
  const category = req.query.category as string | undefined;
  const where = category ? eq(aiKnowledgeBaseTable.category, category) : undefined;
  const entries = await db
    .select()
    .from(aiKnowledgeBaseTable)
    .where(where)
    .orderBy(asc(aiKnowledgeBaseTable.category), asc(aiKnowledgeBaseTable.sortOrder), asc(aiKnowledgeBaseTable.title));
  res.json(entries);
});

router.post("/admin/support/knowledge", requireAdmin, async (req, res): Promise<void> => {
  const parsed = KnowledgeBody.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: "Titre et contenu requis" }); return; }
  const { category, title, content, isActive, sortOrder } = parsed.data;

  const [entry] = await db.insert(aiKnowledgeBaseTable).values({
    category: category || "general",
    title: title.trim(),
    content: content.trim(),
    isActive: isActive !== false,
    sortOrder: sortOrder ?? 0,
  }).returning();

  res.status(201).json(entry);
});

router.put("/admin/support/knowledge/:id", requireAdmin, async (req, res): Promise<void> => {
  const parsedParams = ConversationIdParams.safeParse(req.params);
  const parsedBody = KnowledgeUpdateBody.safeParse(req.body);
  if (!parsedParams.success || !parsedBody.success) { res.status(400).json({ error: "Entrée de base de connaissances invalide." }); return; }
  const { id } = parsedParams.data;
  const { category, title, content, isActive, sortOrder } = parsedBody.data;

  const updates: Record<string, unknown> = {};
  if (category !== undefined) updates.category = category;
  if (title !== undefined) updates.title = title.trim();
  if (content !== undefined) updates.content = content.trim();
  if (isActive !== undefined) updates.isActive = isActive;
  if (sortOrder !== undefined) updates.sortOrder = sortOrder;

  if (Object.keys(updates).length === 0) { res.status(400).json({ error: "Aucun champ à mettre à jour" }); return; }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [entry] = await db.update(aiKnowledgeBaseTable).set(updates as any).where(eq(aiKnowledgeBaseTable.id, id)).returning();
  res.json(entry);
});

router.delete("/admin/support/knowledge/:id", requireAdmin, async (req, res): Promise<void> => {
  const { id } = req.params as Record<string, string>;
  await db.delete(aiKnowledgeBaseTable).where(eq(aiKnowledgeBaseTable.id, id));
  res.json({ success: true });
});

/* ─── AI CONFIG ───────────────────────────────────────────── */
router.get("/admin/support/config", requireAdmin, async (_req, res): Promise<void> => {
  const entries = await db.select().from(aiSupportConfigTable).orderBy(asc(aiSupportConfigTable.group), asc(aiSupportConfigTable.key));

  if (entries.length === 0) {
    await db.insert(aiSupportConfigTable).values(DEFAULT_AI_CONFIG).onConflictDoNothing();
    const seeded = await db.select().from(aiSupportConfigTable).orderBy(asc(aiSupportConfigTable.group), asc(aiSupportConfigTable.key));
    res.json(seeded);
    return;
  }

  const map = Object.fromEntries(entries.map((e) => [e.key, e] as [string, typeof e]));
  for (const def of DEFAULT_AI_CONFIG) {
    if (!map[def.key]) {
      await db.insert(aiSupportConfigTable).values(def).onConflictDoNothing();
    }
  }

  const full = await db.select().from(aiSupportConfigTable).orderBy(asc(aiSupportConfigTable.group), asc(aiSupportConfigTable.key));
  res.json(full);
});

router.put("/admin/support/config", requireAdmin, async (req, res): Promise<void> => {
  const updates = req.body as Record<string, string>;
  if (!updates || typeof updates !== "object") { res.status(400).json({ error: "Données invalides" }); return; }

  for (const [key, value] of Object.entries(updates)) {
    await db
      .insert(aiSupportConfigTable)
      .values({ key, value: String(value), label: key, group: "general" })
      .onConflictDoUpdate({
        target: aiSupportConfigTable.key,
        set: { value: String(value), updatedAt: new Date() },
      });
  }

  res.json({ success: true });
});

/* ─── ENCRYPTED AI PROVIDER TOKEN POOL ─────────────────────── */
type Provider = "openai" | "anthropic";
type ProviderToken = typeof aiProviderTokensTable.$inferSelect;

function tokenResponse(token: ProviderToken) {
  const amount = token.creditAmount === null ? null : Number(token.creditAmount);
  const currency = token.creditCurrency ?? "";
  return {
    id: token.id, provider: token.provider, label: token.label, keyMasked: token.maskedKey,
    model: token.model, priority: token.priority, isActive: token.isActive, status: token.status,
    // OpenAI and Anthropic do not expose a reliable monetary balance from their inference APIs.
    credit: { amount: Number.isFinite(amount) ? amount : null, currency, display: amount === null ? "Balance unavailable from provider API" : `${amount} ${currency}`.trim() },
    rateLimit: {
      requestsRemaining: token.rateLimitRequestsRemaining,
      tokensRemaining: token.rateLimitTokensRemaining,
      reset: token.rateLimitReset?.toISOString() ?? null,
    },
    lastCheckedAt: token.lastCheckedAt?.toISOString() ?? null, lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    lastError: token.lastError, createdAt: token.createdAt.toISOString(), updatedAt: token.updatedAt.toISOString(),
  };
}

function headerNumber(headers: Headers, ...names: string[]): number | null {
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null && /^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function resetDate(headers: Headers): Date | null {
  const value = headers.get("x-ratelimit-reset-requests") ?? headers.get("anthropic-ratelimit-requests-reset") ?? headers.get("retry-after");
  if (!value) return null;
  if (/^\d+$/.test(value)) return new Date(Date.now() + Number(value) * 1000);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function checkToken(token: ProviderToken): Promise<ProviderToken> {
  const key = decrypt(token.encryptedKey);
  if (!key) throw new Error("Stored token cannot be decrypted");
  let response: globalThis.Response;
  try {
    response = token.provider === "openai"
      ? await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: token.model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }) })
      : await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" }, body: JSON.stringify({ model: token.model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }) });
  } catch {
    response = undefined as never;
  }
  let providerError = "";
  if (response && !response.ok) {
    const payload = await response.clone().json().catch(() => null) as {
      error?: { code?: string; type?: string; message?: string };
    } | null;
    providerError = [
      payload?.error?.code,
      payload?.error?.type,
      payload?.error?.message,
    ].filter(Boolean).join(" ").toLowerCase();
  }
  const quotaExhausted = response?.status === 402
    || /insufficient_quota|credit_balance_exhausted|credit balance|billing_error|quota exhausted/.test(providerError);
  const status = !response
    ? "error"
    : response.ok
      ? "healthy"
      : response.status === 401 || response.status === 403
        ? "invalid"
        : quotaExhausted
          ? "exhausted"
          : response.status === 429
            ? "rate_limited"
            : "error";
  const updates = {
    status,
    lastCheckedAt: new Date(),
    lastError: response?.ok
      ? null
      : status === "invalid"
        ? "Clé refusée par le fournisseur"
        : status === "rate_limited"
          ? "Limite temporaire atteinte"
          : status === "exhausted"
            ? "Crédit ou quota épuisé"
            : "Échec de la vérification fournisseur",
    rateLimitRequestsRemaining: response ? headerNumber(response.headers, "x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining") : null,
    rateLimitTokensRemaining: response ? headerNumber(response.headers, "x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining") : null,
    rateLimitReset: response ? resetDate(response.headers) : null, updatedAt: new Date(),
  };
  const [saved] = await db.update(aiProviderTokensTable).set(updates).where(eq(aiProviderTokensTable.id, token.id)).returning();
  return saved!;
}

router.get("/admin/support/provider-tokens", requireAdmin, async (_req, res): Promise<void> => {
  const tokens = await db.select().from(aiProviderTokensTable).orderBy(asc(aiProviderTokensTable.priority), asc(aiProviderTokensTable.createdAt));
  res.json(tokens.map(tokenResponse));
});

router.post("/admin/support/provider-tokens", requireAdmin, async (req, res): Promise<void> => {
  const body = req.body as { provider?: Provider; label?: string; apiKey?: string; model?: string; priority?: number; isActive?: boolean };
  if (!body.apiKey?.trim() || !body.label?.trim() || (body.provider !== "openai" && body.provider !== "anthropic")) { res.status(400).json({ error: "Le fournisseur, le nom et la clé API sont requis" }); return; }
  const model = body.model?.trim() || (body.provider === "anthropic" ? "claude-3-5-haiku-latest" : "gpt-4o-mini");
  const apiKey = body.apiKey.trim();
  const [token] = await db.insert(aiProviderTokensTable).values({ provider: body.provider, label: body.label.trim(), encryptedKey: encrypt(apiKey), maskedKey: maskApiKey(apiKey), model, priority: Number.isFinite(body.priority) ? Math.trunc(body.priority!) : 0, isActive: body.isActive !== false }).returning();
  res.status(201).json(tokenResponse(token!));
});

router.put("/admin/support/provider-tokens/:id", requireAdmin, async (req: Request<{ id: string }>, res): Promise<void> => {
  const body = req.body as { label?: string; apiKey?: string; model?: string; priority?: number; isActive?: boolean };
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.label !== undefined) updates.label = body.label.trim();
  if (body.model !== undefined) updates.model = body.model.trim();
  if (body.priority !== undefined && Number.isFinite(body.priority)) updates.priority = Math.trunc(body.priority);
  if (body.isActive !== undefined) updates.isActive = body.isActive;
  if (body.apiKey?.trim()) { updates.encryptedKey = encrypt(body.apiKey.trim()); updates.maskedKey = maskApiKey(body.apiKey.trim()); updates.status = "unknown"; updates.lastError = null; }
  const [token] = await db.update(aiProviderTokensTable).set(updates).where(eq(aiProviderTokensTable.id, req.params.id)).returning();
  if (!token) { res.status(404).json({ error: "Token not found" }); return; }
  res.json(tokenResponse(token));
});

router.delete("/admin/support/provider-tokens/:id", requireAdmin, async (req: Request<{ id: string }>, res): Promise<void> => {
  await db.delete(aiProviderTokensTable).where(eq(aiProviderTokensTable.id, req.params.id));
  res.json({ success: true });
});

router.post("/admin/support/provider-tokens/:id/check", requireAdmin, async (req: Request<{ id: string }>, res): Promise<void> => {
  const [token] = await db.select().from(aiProviderTokensTable).where(eq(aiProviderTokensTable.id, req.params.id)).limit(1);
  if (!token) { res.status(404).json({ error: "Token not found" }); return; }
  try { res.json(tokenResponse(await checkToken(token))); } catch { res.status(422).json({ error: "Stored token cannot be checked" }); }
});

router.post("/admin/support/provider-tokens/check-all", requireAdmin, async (_req, res): Promise<void> => {
  const tokens = await db.select().from(aiProviderTokensTable).orderBy(asc(aiProviderTokensTable.priority));
  const checked = await Promise.all(tokens.map(async token => { try { return tokenResponse(await checkToken(token)); } catch { return tokenResponse(token); } }));
  res.json(checked);
});

export default router;
