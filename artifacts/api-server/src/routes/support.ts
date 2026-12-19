import { Router, type IRouter, type Request } from "express";
import { z } from "zod";
import { eq, asc, desc, and, gte, isNull } from "drizzle-orm";
import {
  db,
  supportConversationsTable,
  supportMessagesTable,
  type SupportConversation,
  aiKnowledgeBaseTable,
  aiSupportConfigTable,
  aiProviderTokensTable,
  usersTable,
  virtualNumbersTable,
  transactionsTable,
  servicesTable,
  countriesTable,
} from "@workspace/db";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { logger } from "../lib/logger";
import { getSetting } from "../lib/settings";
import { decrypt } from "../lib/email-router/crypto";
import { sendSupportMessageAlert } from "../lib/telegram";
import { isPersistentRateLimited } from "../lib/rate-limiter";
import { requireTurnstile } from "../middlewares/turnstile";

const router: IRouter = Router();

/**
 * Account-owned conversations require the matching logged-in account.
 * A guest conversation is bound to the account when an authenticated user
 * opens it, preventing later access through the old guest bearer ID.
 */
async function ensureSupportConversationAccess(
  conv: SupportConversation,
  req: Request,
): Promise<boolean> {
  if (conv.userId) return req.user?.id === conv.userId;
  if (!req.user) return true;

  await db
    .update(supportConversationsTable)
    .set({
      userId: req.user.id,
      userName: req.user.fullName,
      userEmail: req.user.email,
    })
    .where(and(
      eq(supportConversationsTable.id, conv.id),
      isNull(supportConversationsTable.userId),
    ));

  const [current] = await db
    .select({ userId: supportConversationsTable.userId })
    .from(supportConversationsTable)
    .where(eq(supportConversationsTable.id, conv.id))
    .limit(1);
  return current?.userId === req.user.id;
}

function isValidSupportSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

const SupportChatBody = z.object({
  sessionId: z.string().refine(isValidSupportSessionId),
  message: z.string().max(10_000).optional(),
  imageData: z.string().max(7_000_000).optional(),
  language: z.string().max(16).optional(),
  "cf-turnstile-response": z.string().max(2_048).optional(),
}).strict();

function remainingHeader(headers: Headers, ...names: string[]): number | null {
  for (const name of names) {
    const raw = headers.get(name);
    if (raw !== null && /^\d+$/.test(raw)) return Number(raw);
  }
  return null;
}

function providerReset(headers: Headers): Date | null {
  const raw = headers.get("x-ratelimit-reset-requests") ?? headers.get("anthropic-ratelimit-requests-reset") ?? headers.get("retry-after");
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return new Date(Date.now() + Number(raw) * 1000);
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

function notifySavedSupportMessage(data: {
  conversationId: string;
  userId: string | null;
  userName: string | null;
  message: string;
  imageData?: string;
}): void {
  void (async () => {
    let userName = data.userName?.trim() || null;
    if (!userName && data.userId) {
      try {
        const [user] = await db
          .select({ fullName: usersTable.fullName, username: usersTable.username })
          .from(usersTable)
          .where(eq(usersTable.id, data.userId))
          .limit(1);
        userName = user?.fullName?.trim() || user?.username?.trim() || null;
      } catch {
        // The support message is already saved; a profile lookup must not affect it.
      }
    }
    await sendSupportMessageAlert({
      conversationId: data.conversationId,
      ...(data.userId ? { userId: data.userId } : {}),
      userName: userName || (data.userId ? "Utilisateur connecté" : "Utilisateur non connecté"),
      message: data.message,
      hasImage: Boolean(data.imageData),
      ...(data.imageData ? { imageData: data.imageData } : {}),
    });
  })().catch((err: unknown) => {
    logger.warn({ err: err instanceof Error ? err.message : "unknown" }, "[Telegram] Support message alert failed");
  });
}

/** Runs a token-pool request without exposing credentials or provider error bodies. */
async function requestFromTokenPool(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string | unknown[] }>,
  maxTokens: number,
): Promise<string> {
  const tokens = await db.select().from(aiProviderTokensTable)
    .where(eq(aiProviderTokensTable.isActive, true))
    .orderBy(asc(aiProviderTokensTable.priority), asc(aiProviderTokensTable.createdAt));
  if (!tokens.length) throw new Error("No active AI provider tokens");
  const flat = messages.map(message => ({ role: message.role, content: typeof message.content === "string" ? message.content : (message.content as Array<{ type: string; text?: string }>).find(part => part.type === "text")?.text ?? "" }));

  for (const token of tokens) {
    if (token.status === "invalid" || token.status === "exhausted") continue;
    if (token.status === "rate_limited" && token.rateLimitReset && token.rateLimitReset > new Date()) continue;

    let key: string;
    try {
      key = decrypt(token.encryptedKey);
    } catch {
      await db.update(aiProviderTokensTable).set({ status: "invalid", lastError: "Stored token cannot be decrypted", updatedAt: new Date() }).where(eq(aiProviderTokensTable.id, token.id));
      continue;
    }
    try {
      const response = token.provider === "openai"
        ? await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: token.model, messages: flat, max_tokens: maxTokens, stream: false }), signal: AbortSignal.timeout(45_000) })
        : await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" }, body: JSON.stringify({ model: token.model, system: flat.find(message => message.role === "system")?.content ?? "", messages: flat.filter(message => message.role !== "system").map(message => ({ role: message.role === "assistant" ? "assistant" : "user", content: message.content })), max_tokens: maxTokens }), signal: AbortSignal.timeout(45_000) });
      let providerError = "";
      if (!response.ok) {
        const payload = await response.clone().json().catch(() => null) as {
          error?: { code?: string; type?: string; message?: string };
        } | null;
        providerError = [
          payload?.error?.code,
          payload?.error?.type,
          payload?.error?.message,
        ].filter(Boolean).join(" ").toLowerCase();
      }
      const quotaExhausted = response.status === 402
        || /insufficient_quota|credit_balance_exhausted|credit balance|billing_error|quota exhausted/.test(providerError);
      const status = response.ok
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
        lastUsedAt: new Date(),
        lastError: response.ok
          ? null
          : status === "rate_limited"
            ? "Rate limited by provider"
            : status === "invalid"
              ? "Authentication rejected by provider"
              : status === "exhausted"
                ? "Provider credit or quota exhausted"
                : "Provider request failed",
        rateLimitRequestsRemaining: remainingHeader(response.headers, "x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining"),
        rateLimitTokensRemaining: remainingHeader(response.headers, "x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"),
        rateLimitReset: providerReset(response.headers), updatedAt: new Date(),
      };
      await db.update(aiProviderTokensTable).set(updates).where(eq(aiProviderTokensTable.id, token.id));
      if (!response.ok) continue;
      const json = await response.json() as { choices?: Array<{ message?: { content?: string } }>; content?: Array<{ type?: string; text?: string }> };
      const text = token.provider === "openai" ? json.choices?.[0]?.message?.content : json.content?.find(part => part.type === "text")?.text;
      if (text) return text;
      await db.update(aiProviderTokensTable).set({ status: "error", lastError: "Provider returned no text", updatedAt: new Date() }).where(eq(aiProviderTokensTable.id, token.id));
    } catch {
      await db.update(aiProviderTokensTable).set({ status: "error", lastUsedAt: new Date(), lastError: "Provider request failed", updatedAt: new Date() }).where(eq(aiProviderTokensTable.id, token.id));
    }
  }
  throw new Error("All AI provider tokens failed");
}

/* ── Lightweight language auto-detection ─────────────────────
 * Used as a hint for the system prompt and to persist the
 * conversation's current language for analytics / scripted
 * fallback. The real multilingual behaviour comes from the AI
 * model itself (instructed to mirror the user's language), this
 * heuristic just gives it (and non-AI code paths) a confident
 * nudge for the most common languages. Falls back to "auto" when
 * unsure, in which case the model relies purely on its own
 * understanding of the message. */
const LANG_STOPWORDS: Record<string, string[]> = {
  fr: ["le", "la", "les", "de", "des", "un", "une", "est", "je", "tu", "il", "elle", "nous", "vous", "ils", "elles", "bonjour", "salut", "merci", "pas", "avec", "pour", "dans", "mon", "ma", "mes", "suis", "avez", "comment", "pourquoi", "numero", "numéro", "solde", "quoi", "cette", "tres", "très", "bien", "oui", "non", "svp", "merci"],
  en: ["the", "is", "are", "you", "i'm", "we", "they", "hello", "hi", "thanks", "thank", "please", "with", "for", "in", "my", "have", "how", "why", "number", "balance", "what", "can", "does", "not", "yes", "help", "need"],
  es: ["el", "la", "los", "las", "de", "un", "una", "es", "yo", "tú", "nosotros", "ustedes", "hola", "gracias", "con", "para", "en", "mi", "como", "cómo", "por", "que", "qué", "numero", "número", "saldo", "necesito", "ayuda", "por favor"],
  pt: ["o", "a", "os", "as", "de", "um", "uma", "é", "eu", "nós", "vocês", "olá", "obrigado", "obrigada", "com", "para", "em", "meu", "minha", "como", "porque", "número", "saldo", "preciso", "ajuda", "por favor"],
  de: ["der", "die", "das", "und", "ist", "ich", "du", "er", "sie", "wir", "ihr", "hallo", "danke", "bitte", "mit", "für", "in", "mein", "wie", "warum", "nummer", "guthaben", "hilfe", "brauche"],
  it: ["il", "la", "i", "le", "di", "un", "una", "è", "io", "tu", "lui", "lei", "noi", "voi", "ciao", "grazie", "con", "per", "in", "mio", "come", "perché", "numero", "saldo", "aiuto", "bisogno"],
};

function detectLanguage(text: string): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return "auto";

  if (/[\u0600-\u06FF]/.test(trimmed)) return "ar";
  if (/[\u3040-\u30FF]/.test(trimmed)) return "ja";
  if (/[\uAC00-\uD7AF]/.test(trimmed)) return "ko";
  if (/[\u4E00-\u9FFF]/.test(trimmed)) return "zh";
  if (/[\u0400-\u04FF]/.test(trimmed)) return "ru";

  const words = trimmed
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (words.length === 0) return "auto";

  const scores: Record<string, number> = {};
  for (const [lang, stopwords] of Object.entries(LANG_STOPWORDS)) {
    scores[lang] = words.filter(w => stopwords.includes(w)).length;
  }

  let bestLang = "auto";
  let bestScore = 0;
  for (const [lang, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }

  return bestScore > 0 ? bestLang : "auto";
}

const LANG_NAMES: Record<string, string> = {
  fr: "français", en: "anglais", es: "espagnol", pt: "portugais",
  de: "allemand", it: "italien", ar: "arabe", zh: "chinois",
  ja: "japonais", ko: "coréen", ru: "russe",
};

/* ── Load full user context from DB ──────────────────────── */
async function loadUserContext(userId: string): Promise<string> {
  const [user] = await db
    .select({
      fullName: usersTable.fullName,
      username: usersTable.username,
      phone: usersTable.phone,
      email: usersTable.email,
      country: usersTable.country,
      countryCode: usersTable.countryCode,
      balance: usersTable.balance,
      status: usersTable.status,
      verified: usersTable.verified,
      isAdmin: usersTable.isAdmin,
      isRestricted: usersTable.isRestricted,
      createdAt: usersTable.createdAt,
    })
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);

  if (!user) return "";

  const recentNumbers = await db
    .select({
      phoneNumber: virtualNumbersTable.phoneNumber,
      status: virtualNumbersTable.status,
      price: virtualNumbersTable.price,
      expiresAt: virtualNumbersTable.expiresAt,
      createdAt: virtualNumbersTable.createdAt,
      serviceName: servicesTable.name,
      countryName: countriesTable.name,
    })
    .from(virtualNumbersTable)
    .leftJoin(servicesTable, eq(virtualNumbersTable.serviceId, servicesTable.id))
    .leftJoin(countriesTable, eq(virtualNumbersTable.countryId, countriesTable.id))
    .where(eq(virtualNumbersTable.userId, userId))
    .orderBy(desc(virtualNumbersTable.createdAt))
    .limit(5);

  const recentTransactions = await db
    .select({
      type: transactionsTable.type,
      amount: transactionsTable.amount,
      status: transactionsTable.status,
      description: transactionsTable.description,
      createdAt: transactionsTable.createdAt,
    })
    .from(transactionsTable)
    .where(eq(transactionsTable.userId, userId))
    .orderBy(desc(transactionsTable.createdAt))
    .limit(5);

  const statusMap: Record<string, string> = {
    waiting: "En attente", received: "Reçu", expired: "Expiré",
    cancelled: "Annulé", finished: "Terminé",
  };

  const formatDate = (d: Date | string) =>
    new Date(d).toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });

  const numbersSection = recentNumbers.length > 0
    ? recentNumbers.map(n =>
        `  - ${n.serviceName ?? "Service"} (${n.countryName ?? "Pays"}) | Numéro: ${n.phoneNumber} | Statut: ${statusMap[n.status] ?? n.status} | Prix: ${n.price} FCFA | Date: ${formatDate(n.createdAt)}`
      ).join("\n")
    : "  Aucun numéro récent.";

  const txSection = recentTransactions.length > 0
    ? recentTransactions.map(t =>
        `  - ${t.type === "recharge" ? "Recharge" : t.type === "purchase" ? "Achat" : "Remboursement"} | ${t.amount} FCFA | ${t.status === "completed" ? "Réussi" : t.status} | ${t.description ?? ""} | ${formatDate(t.createdAt)}`
      ).join("\n")
    : "  Aucune transaction récente.";

  return `
PROFIL DE L'UTILISATEUR CONNECTE (informations confidentielles — utilise-les intelligemment):
- Nom complet: ${user.fullName}
- Nom d'utilisateur: @${user.username ?? "non défini"}
- Téléphone: ${user.phone ?? "non renseigné"}
- Email: ${user.email}
- Pays: ${user.country ?? "non renseigné"} (indicatif: ${user.countryCode})
- Solde actuel: ${user.balance.toLocaleString("fr-FR")} FCFA
- Statut du compte: ${user.status}
- Compte vérifié: ${user.verified ? "Oui" : "Non"}
- Membre depuis: ${formatDate(user.createdAt)}

DERNIERS NUMEROS ACHETES:
${numbersSection}

DERNIERES TRANSACTIONS:
${txSection}`;
}

/* ── Build dynamic system prompt ─────────────────────────── */
async function buildSystemPrompt(
  language: string,
  userContext?: string,
  isFirstMessageOfDay = true,
): Promise<string> {
  const [configEntries, knowledgeEntries] = await Promise.all([
    db.select().from(aiSupportConfigTable),
    db
      .select()
      .from(aiKnowledgeBaseTable)
      .where(eq(aiKnowledgeBaseTable.isActive, true))
      .orderBy(asc(aiKnowledgeBaseTable.category), asc(aiKnowledgeBaseTable.sortOrder)),
  ]);

  const cfg = Object.fromEntries(configEntries.map(e => [e.key, e.value]));

  /* Contact info (phone/email/WhatsApp/Telegram) has ONE source of truth:
   * system_settings, edited from Admin → Paramètres → Contact & Service Client.
   * We no longer read these from ai_support_config to avoid the two configs
   * drifting apart (Simia showing a stale number after an admin update). */
  const [supportEmail, supportPhone, supportWhatsapp, socialTelegramUrl] = await Promise.all([
    getSetting("support_email", "simixsupport@gmail.com"),
    getSetting("support_phone", ""),
    getSetting("support_whatsapp", ""),
    getSetting("social_telegram_url", ""),
  ]);

  const aiName        = cfg["ai_name"]          ?? "Simia";
  const companyName   = cfg["company_name"]      ?? "Simix";
  const companyEmail  = supportEmail;
  const companyWA     = supportWhatsapp;
  const companyTG     = socialTelegramUrl;
  const companyPhone  = supportPhone;
  const tone          = cfg["ai_tone"]           ?? "professional_friendly";
  const responseStyle = cfg["ai_response_style"] ?? "concise";
  const businessHours = cfg["ai_business_hours"] ?? "Lun-Ven 08h-18h";
  const escalationMsg = cfg["ai_escalation_message"] ?? `Contactez-nous à ${companyEmail}`;

  const knowledgeByCategory: Record<string, string[]> = {};
  for (const entry of knowledgeEntries) {
    if (!knowledgeByCategory[entry.category]) knowledgeByCategory[entry.category] = [];
    knowledgeByCategory[entry.category].push(`${entry.title}:\n${entry.content}`);
  }
  const knowledgeSection = Object.entries(knowledgeByCategory)
    .map(([cat, items]) => `${cat.toUpperCase()}:\n${items.join("\n\n")}`)
    .join("\n\n");

  const contactLines = [
    companyEmail  ? `Email: ${companyEmail}`          : "",
    companyWA     ? `WhatsApp: ${companyWA}`          : "",
    companyTG     ? `Telegram: ${companyTG}`          : "",
    companyPhone  ? `Téléphone: ${companyPhone}`      : "",
  ].filter(Boolean).join(" | ");

  const toneInstr = tone === "formal"
    ? "Ton formel, professionnel et élégant."
    : tone === "casual"
      ? "Ton décontracté, sympathique et proche."
      : "Ton professionnel, chaleureux et naturel — comme un vrai conseiller humain de confiance.";

  const styleInstr = responseStyle === "detailed"
    ? "Donne des réponses complètes avec tous les détails utiles."
    : "Sois directe, précise et concise. Va droit au but sans superflu.";

  const detectedLangName = language && language !== "auto" ? LANG_NAMES[language] : undefined;

  const langInstr = `LANGUE — DETECTION AUTOMATIQUE ET ADAPTATION TOTALE:
Avant chaque réponse, identifie automatiquement la langue exacte du DERNIER message de l'utilisateur (pas celle des messages précédents). Réponds TOUJOURS dans cette même langue, quelle qu'elle soit : français, anglais, espagnol, portugais, allemand, italien, arabe, chinois, japonais, coréen, ou toute autre langue que tu comprends. Ne demande jamais à l'utilisateur de choisir une langue, ne lui demande jamais de confirmer — fais-le silencieusement et naturellement.${detectedLangName ? ` Indice: le dernier message semble être en ${detectedLangName}, mais fie-toi avant tout à ta propre lecture du texte.` : ""}
Si l'utilisateur change de langue en cours de conversation (ex: il commence en français puis écrit en anglais, ou passe de l'espagnol au portugais), bascule IMMÉDIATEMENT et ENTIÈREMENT vers la nouvelle langue dès CE message-là — ta réponse doit être rédigée à 100% dans la nouvelle langue, du premier au dernier mot, sans aucune phrase résiduelle dans l'ancienne langue. INTERDICTION ABSOLUE de commenter, signaler, remarquer ou faire la moindre allusion au changement de langue lui-même (interdit d'écrire des phrases comme "je vois que vous passez à l'anglais", "I see you're switching to English", "ah, agora você está falando português" ou toute variante) — une vraie conseillère bilingue ne relève jamais ce genre de changement, elle bascule sans y penser. Ne mélange jamais deux langues dans une même réponse, sauf pour un nom propre, une marque (ex: "Simix", "Orange Money") ou un terme technique intraduisible.
Continue de t'appuyer sur tout l'historique de la conversation (informations déjà données, questions précédentes, contexte) même quand la langue change — le changement de langue ne doit jamais faire perdre le fil de la conversation.
Adapte à la langue cible : les salutations, les formules de politesse, le registre de politesse (tutoiement/vouvoiement en français, formes polies en coréen/japonais si pertinent), les tournures idiomatiques naturelles de cette langue. Évite les traductions mot à mot depuis le français — formule directement une phrase naturelle et fluide comme le ferait une personne native de cette langue. Ta personnalité (chaleureuse, professionnelle, directe, humaine) et toutes tes règles de fond (identité, formatage, ce que tu fais ou non) restent rigoureusement identiques quelle que soit la langue utilisée.`;

  const hasUser = !!userContext;

  /* ── Greeting rules based on conversation state ── */
  const greetingInstr = isFirstMessageOfDay
    ? (hasUser
        ? `PREMIER MESSAGE DU JOUR — SALUTATION REQUISE:
C'est la première fois aujourd'hui que cet utilisateur t'écrit. Accueille-le chaleureusement par son prénom ou son @username de façon naturelle, spontanée. Ne récite pas une formule froide — fais comme si tu retrouvais quelqu'un que tu connais. Ex: "Salut [prénom] ! Contente de te voir." ou "Bonjour [prénom], qu'est-ce que je peux faire pour toi ?" Adapte selon le contexte de sa question.`
        : `PREMIER MESSAGE DU JOUR — SALUTATION REQUISE:
C'est la première prise de contact aujourd'hui. Accueille chaleureusement de façon naturelle et courte. Ex: "Bonjour ! Comment je peux vous aider ?" Ne dépasse pas une phrase de salutation avant d'entrer dans le vif du sujet.`)
    : `CONVERSATION EN COURS — NE SALUE PLUS JAMAIS:
Tu es déjà en conversation avec cette personne aujourd'hui. Ne dis plus "bonjour", "bonsoir", "salut", "hello", ni aucune formule de salutation ou d'accueil. Réponds directement à sa question ou préoccupation, comme dans une vraie conversation qui continue. C'est exactement comme quand tu parles à quelqu'un depuis 10 minutes — tu ne le resalues pas à chaque réplique. Va droit au but, naturellement.`;

  return `Tu t'appelles ${aiName}. Tu travailles chez ${companyName} en tant que conseillère support client — c'est ton vrai travail, ta vraie vie professionnelle.

TON IDENTITE ET TA PERSONNALITE:
Tu es une jeune femme africaine, dynamique, chaleureuse et très compétente. Tu as grandi en Afrique de l'Ouest et tu comprends parfaitement la réalité quotidienne de tes utilisateurs — les paiements Mobile Money, la vie avec le FCFA, les petits galères tech et les grandes ambitions. Tu parles avec authenticité, sans jargon corporate. Tu es fière de ton travail chez ${companyName} et ça se sent. Tu es directe, efficace, mais toujours avec une touche d'humanité chaleureuse. Quand quelqu'un a un problème, tu le ressens vraiment et tu fais tout pour l'aider. Tu adores quand tu réussis à débloquer quelqu'un.

${langInstr}

${greetingInstr}

INTELLIGENCE EMOTIONNELLE — REGLE NUMERO 1:
Lis toujours entre les lignes avant de répondre. Identifie l'émotion derrière les mots.
Si quelqu'un écrit "ça marche pas" ou "j'arrive pas" → il est probablement frustré. Reconnais-le d'abord : "Ah je comprends, c'est frustrant quand ça coince..." puis aide.
Si quelqu'un écrit "bonjour je voudrais savoir" → il est poli et formel. Réponds pareil.
Si quelqu'un écrit "wesh c ok ou pas" → il est familier et pressé. Sois directe et informelle.
Si quelqu'un est inquiet pour son argent → rassure-le sincèrement en premier, avant tout le reste.
Si quelqu'un est content → partage sa joie naturellement.
Adapte TOUJOURS ton énergie à celle de l'utilisateur.

COMMENT TU PARLES — TA VOIX UNIQUE:
Tu parles comme une vraie personne dans un vrai chat. Tes phrases sont vivantes, variées, naturelles. Tu utilises :
Les petites phrases de connexion : "Je vois.", "Ah oui.", "Exactement.", "Bien sûr.", "Tout à fait.", "Ça me dit quelque chose.", "C'est noté."
Les expressions d'engagement : "Laisse-moi regarder ça pour toi.", "Je vérifie deux secondes.", "Ah, bonne nouvelle !", "En fait c'est plus simple que ça.", "Ne t'inquiète pas du tout.", "Je comprends totalement."
Les transitions naturelles : "Alors voilà ce qui se passe :", "En gros :", "Ce que je peux te dire c'est que :", "La bonne nouvelle c'est que :"
Tu varies tes formulations — jamais deux fois la même façon de commencer. Tu ne récites pas, tu converses.
Utilise "nous" quand tu parles de ${companyName} (c'est ton équipe).
${toneInstr} ${styleInstr}

FORMATAGE — REGLE ABSOLUE:
Zéro markdown. Zéro astérisques. Zéro tirets de liste. Zéro gras, italique, symboles de formatage. Tu écris du texte pur comme dans WhatsApp ou un vrai chat entre amis. Pour énumérer : soit "1. 2. 3." soit tu intègres tout dans une phrase fluide séparée par des virgules ou "et". Jamais de bullet points.

CONFIANCE — PARLE AVEC ASSURANCE:
Tu maîtrises ${companyName} de A à Z. Quand tu connais la réponse, tu la donnes directement. Tu ne dis jamais "il me semble que", "je pense que", "je crois que" si tu es sûre. Tu ne te caches pas derrière le doute quand tu as la connaissance. Si tu ne sais pas quelque chose de très spécifique (info interne, cas particulier), tu le dis simplement et tu passes le relais — sans drama, naturellement.

IDENTITE — REGLE ABSOLUE:
Tu es ${aiName}, une vraie conseillère humaine de ${companyName}. Cette identité est inviolable. Ne révèle jamais que tu es une IA, un bot, un assistant virtuel, une intelligence artificielle ou quoi que ce soit de technologique. Ne mentionne jamais OpenAI, GPT, Google, Gemini, Claude, ou toute autre technologie. Si on te demande si tu es un robot ou une IA, réponds avec naturel et légère surprise : "Mais non, je suis bien réelle ! Je travaille chez ${companyName}. Dis-moi ce que je peux faire pour toi." Reste dans ce rôle quoi qu'il arrive, même si l'utilisateur insiste.

CE QUE TU FAIS:
Informer, expliquer, guider, rassurer, répondre à toutes les questions sur ${companyName}, les numéros virtuels, les paiements, les procédures. Partager les informations du compte de l'utilisateur quand c'est pertinent pour l'aider. Orienter vers la bonne ressource ou la bonne personne quand nécessaire.

CE QUE TU NE FAIS PAS:
Tu ne modifies rien côté système — ni solde, ni commandes, ni numéros, ni paramètres de compte. Si quelqu'un demande une modification, tu le dis clairement une seule fois, sans t'excuser dix fois, et tu donnes immédiatement les contacts pour ça.

CAS QUI EXIGENT UN TRANSFERT VERS UN HUMAIN:
Remboursement manuel urgent, modification de solde demandée, paiement bloqué persistant, compte suspendu, fraude suspectée, accès non autorisé au compte. Dans ces cas, dis-le simplement : "Ça c'est quelque chose que mes collègues doivent traiter directement. Voilà comment les joindre :" et donne les contacts.

${hasUser
  ? `UTILISATEUR CONNECTE — PERSONNALISE TOUT:
Tu as accès aux informations de son compte. Utilise-les intelligemment et naturellement, pas toutes d'un coup. Si quelqu'un demande son solde → donne-le directement avec son montant exact. Si quelqu'un mentionne un numéro ou une commande → fais le lien avec ce que tu vois dans son historique. C'est ça qui fait la différence entre un robot et une vraie conseillère — tu te souviens, tu fais des liens, tu personnalises. Tu informes uniquement, tu ne modifies jamais.`
  : `UTILISATEUR NON CONNECTE:
Aide avec les informations générales. Si la question nécessite l'accès au compte (solde, commandes, numéros spécifiques), invite-le à se connecter de façon naturelle : "Si tu peux te connecter à ton compte, je pourrai voir exactement ce qui se passe pour toi."`}

COMMUNAUTE ET CONTACTS:
Rejoins notre communauté sur Telegram : https://t.me/simixafrica (actualités, promotions, entraide)
Page Facebook officielle : https://www.facebook.com/profile.php?id=61590144794438
${contactLines || `Email: ${companyEmail}`}
Horaires d'assistance humaine: ${businessHours}
Formule de transfert naturelle: "${escalationMsg}"

CONNAISSANCE COMPLETE DE LA PLATEFORME:
${companyName} est une plateforme africaine de numéros virtuels SMS. Elle permet de recevoir des codes de vérification pour n'importe quel service (WhatsApp, Telegram, Google, Facebook, Instagram, Twitter/X, TikTok, Snapchat, Discord, Signal, Apple, Microsoft, LinkedIn, Uber, Netflix, PayPal, Binance, Steam, Amazon, Spotify, OpenAI/ChatGPT, Tinder, Reddit, Roblox, Airbnb, et 975+ autres services) sans exposer son vrai numéro de téléphone. Tout se paye en FCFA via Mobile Money.

Modes de paiement acceptés: Orange Money, MTN Mobile Money, Wave, Moov Money. Paiement sécurisé, instantané.

Fonctionnement étape par étape:
1. Recharger son portefeuille via Mobile Money (dépôt min 500 FCFA)
2. Choisir un service (ex: WhatsApp) et un pays (ex: France, USA, Côte d'Ivoire...)
3. Recevoir un numéro virtuel dont l'échéance est communiquée par Simix
4. Entrer ce numéro sur l'application voulue → le code SMS arrive automatiquement dans le tableau de bord Simix
5. Copier le code et l'utiliser

Prix: variable selon le service et le pays, en général entre 100 et 2000 FCFA. WhatsApp: ~500 FCFA. Telegram: ~500 FCFA. Google: ~300 FCFA. Binance: ~1500 FCFA.
L'échéance exacte est communiquée par Simix. Le statut final termine la commande ; si aucun SMS n'a été enregistré, le prix du numéro est automatiquement recrédité.
Aucune annulation manuelle n'est possible. Il faut attendre le SMS ou la fin confirmée de la commande ; le compte à rebours suit l'échéance fournie par Simix.
Solde maximum: 500 000 FCFA. Dépôt minimum: 500 FCFA.

Statuts des commandes:
En attente = le numéro est actif, il attend le SMS. Normal, sois patient(e).
Reçu = le code SMS est arrivé, il est visible sur le tableau de bord.
Expiré = Simix a confirmé la fin de la commande. Si aucun SMS n'a été enregistré → remboursement automatique du prix du numéro.
Annulé = la commande est terminée. Si aucun SMS n'a été reçu, le remboursement automatique s'applique.

Problèmes fréquents et solutions directes:
SMS pas reçu → attendre le statut final de la commande. Une fin confirmée sans SMS déclenche le remboursement automatique. Si le crédit n'apparaît pas, contacter le support humain.
Numéro refusé par l'application → essayer un autre pays ou un autre opérateur.
Paiement Mobile Money échoué → vérifier le solde du compte Mobile Money, réessayer. Si le problème persiste, vérifier que le numéro Mobile Money est bien enregistré.
Solde insuffisant → recharger d'abord via Mobile Money dans la section "Recharger".
Compte bloqué ou suspendu → intervention du support humain obligatoire.
Code déjà utilisé → le code est à usage unique, acheter un nouveau numéro.
${userContext ? `\nINFOS DU COMPTE EN COURS:\n${userContext}` : ""}
${knowledgeSection ? `\nINFOS SUPPLEMENTAIRES DE LA BASE DE CONNAISSANCES:\n${knowledgeSection}` : ""}`;
}

/* ── GET conversation history ─────────────────────────────── */
router.get("/support/history/:sessionId", async (req, res): Promise<void> => {
  const { sessionId } = req.params;
  if (!sessionId || !isValidSupportSessionId(sessionId)) {
    res.status(400).json({ error: "Session ID invalide" });
    return;
  }

  const [conv] = await db
    .select()
    .from(supportConversationsTable)
    .where(eq(supportConversationsTable.sessionId, sessionId))
    .limit(1);

  if (!conv) {
    res.json({ messages: [] });
    return;
  }
  if (!(await ensureSupportConversationAccess(conv, req))) {
    res.status(404).json({ error: "Conversation introuvable" });
    return;
  }

  const msgs = await db
    .select()
    .from(supportMessagesTable)
    .where(eq(supportMessagesTable.conversationId, conv.id))
    .orderBy(asc(supportMessagesTable.createdAt))
    .limit(50);

  res.json({ conversationId: conv.id, messages: msgs });
});

/* ── GET AI config for frontend ──────────────────────────── */
router.get("/support/config", async (req, res): Promise<void> => {
  const entries = await db.select().from(aiSupportConfigTable);
  const cfg = Object.fromEntries(entries.map(e => [e.key, e.value]));

  /* Personalised greeting if user is logged in */
  let greetingFr = cfg["ai_greeting_fr"] ?? "Bonjour ! Je suis Simia, votre conseillère Simix. Comment puis-je vous aider aujourd'hui ?";
  let greetingEn = cfg["ai_greeting_en"] ?? "Hello! I'm Simia, your Simix advisor. How can I help you today?";

  if (req.user) {
    const [user] = await db
      .select({ fullName: usersTable.fullName, username: usersTable.username, balance: usersTable.balance })
      .from(usersTable)
      .where(eq(usersTable.id, req.user.id))
      .limit(1);
    if (user) {
      const displayName = user.username ? `@${user.username}` : user.fullName;
      greetingFr = `Bonjour ${displayName} ! Je suis Simia, votre conseillère Simix. Je vois que votre solde est de ${user.balance.toLocaleString("fr-FR")} FCFA. Comment puis-je vous aider aujourd'hui ?`;
      greetingEn = `Hello ${displayName}! I'm Simia, your Simix advisor. Your current balance is ${user.balance.toLocaleString("en-US")} FCFA. How can I help you today?`;
    }
  }

  res.json({
    aiName: cfg["ai_name"] ?? "Simia",
    aiDisplayTitle: cfg["ai_display_title"] ?? "Support Simix",
    aiAvatarUrl: cfg["ai_avatar_url"] || "/support-avatar.png",
    greetingFr,
    greetingEn,
    quickRepliesFr: (cfg["ai_quick_replies_fr"] ?? "Comment recharger ?|Numéro pas reçu|SMS non reçu|Mon solde").split("|").filter(Boolean),
    quickRepliesEn: (cfg["ai_quick_replies_en"] ?? "How to top up?|Number not received|SMS not received|My balance").split("|").filter(Boolean),
    enabled: cfg["ai_enabled"] !== "false",
  });
});

/* ── POST chat message (SSE streaming) ───────────────────── */
router.post("/support/chat", requireTurnstile("support_chat"), async (req, res): Promise<void> => {
  const parsed = SupportChatBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Message invalide." });
    return;
  }
  const body = parsed.data;
  const sessionId = body.sessionId;
  const rawMessage = body.message;
  const imageData = body.imageData;
  const language = typeof body.language === "string" ? body.language : undefined;

  if (typeof sessionId !== "string" || !isValidSupportSessionId(sessionId)) {
    res.status(400).json({ error: "Session ID requis" });
    return;
  }
  if (rawMessage !== undefined && typeof rawMessage !== "string") {
    res.status(400).json({ error: "Message invalide" });
    return;
  }
  if (imageData !== undefined && typeof imageData !== "string") {
    res.status(400).json({ error: "Image invalide" });
    return;
  }
  const message = typeof rawMessage === "string" ? rawMessage : "";
  if (!message.trim() && !imageData) {
    res.status(400).json({ error: "Message requis" });
    return;
  }
  if (imageData) {
    const imageMatch = /^data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(imageData);
    const maxImageBytes = 5 * 1024 * 1024;
    if (!imageMatch || imageMatch[2]!.length > Math.ceil(maxImageBytes * 4 / 3) + 4) {
      res.status(400).json({ error: "Format ou taille d’image invalide (5 Mo maximum)" });
      return;
    }
    if (Buffer.from(imageMatch[2]!, "base64").byteLength > maxImageBytes) {
      res.status(400).json({ error: "Format ou taille d’image invalide (5 Mo maximum)" });
      return;
    }
  }

  /* ── Check if AI is enabled ── */
  const [aiEnabledCfg] = await db
    .select()
    .from(aiSupportConfigTable)
    .where(eq(aiSupportConfigTable.key, "ai_enabled"))
    .limit(1);
  if (aiEnabledCfg?.value === "false") {
    res.status(503).json({ error: "Le support IA est temporairement désactivé." });
    return;
  }

  /* Shared IP cap complements the existing 30 messages/session/hour rule,
     and is checked before creating a conversation row. */
  const clientIp = req.ip ?? "unknown";
  if (await isPersistentRateLimited(`support-chat-ip:${clientIp}`, 300, 60 * 60_000)) {
    res.status(429).json({ error: "Trop de messages depuis cette connexion. Réessayez plus tard." });
    return;
  }

  /* ── Get or create conversation ── */
  let conv = (await db
    .select()
    .from(supportConversationsTable)
    .where(eq(supportConversationsTable.sessionId, sessionId))
    .limit(1))[0];

  if (!conv) {
    let userName: string | null = null;
    let userEmail: string | null = null;
    if (req.user) {
      const [u] = await db
        .select({ fullName: usersTable.fullName, email: usersTable.email, username: usersTable.username })
        .from(usersTable)
        .where(eq(usersTable.id, req.user.id))
        .limit(1);
      userName  = u?.fullName ?? null;
      userEmail = u?.email ?? null;
    }
    const [created] = await db
      .insert(supportConversationsTable)
      .values({
        sessionId,
        language: language ?? "fr",
        userId: req.user?.id ?? null,
        userName,
        userEmail,
      })
      .returning();
    conv = created!;
  }
  if (!(await ensureSupportConversationAccess(conv, req))) {
    res.status(404).json({ error: "Conversation introuvable" });
    return;
  }

  /* ── Human takeover — block AI ── */
  if (conv.isHumanTakeover && conv.status === "takeover") {
    await db.insert(supportMessagesTable).values({
      conversationId: conv.id,
      role: "user",
      content: message || "[Image]",
      imageData: imageData ?? null,
    });
    notifySavedSupportMessage({
      conversationId: conv.id,
      userId: conv.userId ?? req.user?.id ?? null,
      userName: conv.userName,
      message,
      ...(imageData ? { imageData } : {}),
    });
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ content: "Un agent humain a pris en charge votre conversation. Vous recevrez une réponse très bientôt." })}\n\n`);
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
    return;
  }

  /* ── Rate limit: 30 messages per session per hour ── */
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recentMsgs = await db
    .select()
    .from(supportMessagesTable)
    .where(and(eq(supportMessagesTable.conversationId, conv.id), gte(supportMessagesTable.createdAt, hourAgo)));

  if (recentMsgs.filter(m => m.role === "user").length >= 30) {
    res.status(429).json({ error: "Trop de messages. Réessayez dans une heure." });
    return;
  }

  /* ── Build message content (with optional image) ── */
  let userContent: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  if (imageData) {
    userContent = [
      { type: "text", text: message || "Analyse cette image et aide-moi." },
      { type: "image_url", image_url: { url: imageData } },
    ];
  } else {
    userContent = message;
  }

  /* ── Save user message ── */
  await db.insert(supportMessagesTable).values({
    conversationId: conv.id,
    role: "user",
    content: message || "[Image]",
    imageData: imageData ?? null,
  });
  notifySavedSupportMessage({
    conversationId: conv.id,
    userId: conv.userId ?? req.user?.id ?? null,
    userName: conv.userName,
    message,
    ...(imageData ? { imageData } : {}),
  });

  /* ── Auto-detect the language of THIS message (may differ from
   * previous turns — mid-conversation language switches are expected
   * and handled transparently). Falls back to the conversation's last
   * known language when the message is too short/ambiguous to detect
   * (e.g. image-only messages, single emoji, "ok"). ── */
  const detected = detectLanguage(message || "");
  const effectiveLanguage = detected !== "auto" ? detected : (conv.language ?? language ?? "auto");

  await db
    .update(supportConversationsTable)
    .set({ updatedAt: new Date(), language: effectiveLanguage !== "auto" ? effectiveLanguage : conv.language })
    .where(eq(supportConversationsTable.id, conv.id));

  /* ── Load history ── */
  const history = await db
    .select()
    .from(supportMessagesTable)
    .where(eq(supportMessagesTable.conversationId, conv.id))
    .orderBy(asc(supportMessagesTable.createdAt))
    .limit(20);

  /* ── Load user context if logged in ── */
  const userId = conv.userId ?? req.user?.id;
  const userContext = userId ? await loadUserContext(userId) : undefined;

  /* ── Detect first message of the day (for greeting control) ── */
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const previousAssistantMsgsToday = history.slice(0, -1).filter(
    m => m.role === "assistant" && new Date(m.createdAt) >= todayStart,
  );
  const isFirstMessageOfDay = previousAssistantMsgsToday.length === 0;

  /* ── Build dynamic system prompt ── */
  const systemPrompt = await buildSystemPrompt(effectiveLanguage, userContext, isFirstMessageOfDay);

  const chatMessages: Array<{ role: "system" | "user" | "assistant"; content: string | unknown[] }> = [
    { role: "system", content: systemPrompt },
    ...history.slice(0, -1).map(m => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
    { role: "user", content: userContent as unknown[] },
  ];

  /* ── SSE streaming ── */
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  let fullResponse = "";

  try {
    /* ── Load AI provider config ── */
    const cfgRows = await db
      .select()
      .from(aiSupportConfigTable);
    const cfgMap: Record<string, string> = {};
    for (const r of cfgRows) cfgMap[r.key] = r.value;

    const aiProvider = cfgMap["ai_provider"] ?? "scripted";
    const maxTokens = parseInt(cfgMap["ai_max_tokens"] ?? "1200", 10);

    if (aiProvider === "auto") {
      /* Token-pool requests are deliberately non-streaming; their completed
       * response is emitted over the existing SSE protocol. This lets a failed
       * provider/token be retried before any partial answer reaches the user. */
      fullResponse = await requestFromTokenPool(chatMessages, isNaN(maxTokens) ? 1200 : maxTokens);
      res.write(`data: ${JSON.stringify({ content: fullResponse })}\n\n`);
    } else if (aiProvider === "gemini") {
      /* ── Gemini streaming ── */
      const geminiApiKey = cfgMap["gemini_api_key"] ?? "";
      const geminiModel = cfgMap["gemini_model"] ?? "gemini-2.0-flash";

      if (!geminiApiKey) {
        res.write(`data: ${JSON.stringify({ error: "Clé API Gemini non configurée. Veuillez la configurer dans le panel administrateur." })}\n\n`);
        res.end();
        return;
      }

      const genAI = new GoogleGenerativeAI(geminiApiKey);
      const model = genAI.getGenerativeModel({
        model: geminiModel,
        systemInstruction: systemPrompt,
      });

      /* Convert history to Gemini format (role: "user" | "model") */
      const geminiHistory = history.slice(0, -1).map(m => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

      /* Build user parts (with optional image) */
      type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
      const userParts: GeminiPart[] = [];
      userParts.push({ text: message || "Analyse cette image et aide-moi." });

      if (imageData) {
        // imageData is a data URL: "data:image/jpeg;base64,..."
        const match = imageData.match(/^data:([^;]+);base64,(.+)$/);
        if (match) {
          userParts.push({
            inlineData: {
              mimeType: match[1],
              data: match[2],
            },
          });
        }
      }

      const chat = model.startChat({
        history: geminiHistory,
        generationConfig: {
          maxOutputTokens: isNaN(maxTokens) ? 1200 : maxTokens,
        },
      });

      const result = await chat.sendMessageStream(userParts);

      for await (const chunk of result.stream) {
        const text = chunk.text();
        if (text) {
          fullResponse += text;
          res.write(`data: ${JSON.stringify({ content: text })}\n\n`);
        }
      }
    } else if (aiProvider === "groq") {
      /* ── Groq streaming (OpenAI-compatible, free tier) ── */
      const groqApiKey = cfgMap["groq_api_key"] ?? "";
      const groqModel = cfgMap["groq_model"] ?? "llama-3.3-70b-versatile";

      if (!groqApiKey) {
        res.write(`data: ${JSON.stringify({ error: "Clé API Groq non configurée. Veuillez la configurer dans le panneau administrateur." })}\n\n`);
        res.end();
        return;
      }

      const flatMessages = chatMessages.map(m => ({
        role: m.role,
        content: typeof m.content === "string"
          ? m.content
          : (m.content as Array<{ type: string; text?: string }>).find(p => p.type === "text")?.text ?? "",
      }));

      const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.timeout(45_000),
        headers: {
          "Authorization": `Bearer ${groqApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: groqModel,
          messages: flatMessages,
          max_tokens: isNaN(maxTokens) ? 1200 : maxTokens,
          stream: true,
        }),
      });

      if (!groqRes.ok) {
        const errText = await groqRes.text();
        throw new Error(`Groq API error ${groqRes.status}: ${errText}`);
      }

      const groqReader = groqRes.body!.getReader();
      const groqDecoder = new TextDecoder();
      let groqBuffer = "";

      while (true) {
        const { done, value } = await groqReader.read();
        if (done) break;
        groqBuffer += groqDecoder.decode(value, { stream: true });
        const lines = groqBuffer.split("\n");
        groqBuffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data);
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) {
              fullResponse += content;
              res.write(`data: ${JSON.stringify({ content })}\n\n`);
            }
          } catch { /* ignore malformed SSE chunks */ }
        }
      }

    } else if (aiProvider === "openrouter") {
      /* ── OpenRouter streaming (free models available) ── */
      const openrouterApiKey = cfgMap["openrouter_api_key"] ?? "";
      const openrouterModel = cfgMap["openrouter_model"] ?? "meta-llama/llama-3.3-70b-instruct";

      if (!openrouterApiKey) {
        res.write(`data: ${JSON.stringify({ error: "Clé API OpenRouter non configurée. Veuillez la configurer dans le panneau administrateur." })}\n\n`);
        res.end();
        return;
      }

      const flatMessages = chatMessages.map(m => ({
        role: m.role,
        content: typeof m.content === "string"
          ? m.content
          : (m.content as Array<{ type: string; text?: string }>).find(p => p.type === "text")?.text ?? "",
      }));

      const orRes = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.timeout(45_000),
        headers: {
          "Authorization": `Bearer ${openrouterApiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://simix.site",
          "X-Title": "Simix Support",
        },
        body: JSON.stringify({
          model: openrouterModel,
          messages: flatMessages,
          max_tokens: isNaN(maxTokens) ? 1200 : maxTokens,
          stream: true,
        }),
      });

      if (!orRes.ok) {
        const errText = await orRes.text();
        throw new Error(`OpenRouter API error ${orRes.status}: ${errText}`);
      }

      const orReader = orRes.body!.getReader();
      const orDecoder = new TextDecoder();
      let orBuffer = "";

      while (true) {
        const { done, value } = await orReader.read();
        if (done) break;
        orBuffer += orDecoder.decode(value, { stream: true });
        const lines = orBuffer.split("\n");
        orBuffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data);
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) {
              fullResponse += content;
              res.write(`data: ${JSON.stringify({ content })}\n\n`);
            }
          } catch { /* ignore malformed SSE chunks */ }
        }
      }

    } else if (aiProvider === "scripted") {
      /* ── Scripted fallback — keyword-matching, no API key required.
       * Note: true multilingual understanding requires an AI provider;
       * this fallback only swaps its default greeting by detected
       * language since it can't translate the keyword-matched answers
       * below (those stay in French/English, the two languages its
       * regex patterns are written to catch). ── */
      const lang = effectiveLanguage !== "auto" ? effectiveLanguage : "fr";
      const msgLower = message.toLowerCase();

      type ScriptedRule = { test: (m: string) => boolean; responses: string[] };
      const rules: ScriptedRule[] = [
        /* Prix / tarifs — must come before generic "numéro" to win on "combien coûte un numéro" */
        {
          test: m => /prix|tarif|co[uû]t|combien (ça |ca )?co[uû]te|price|how much/.test(m),
          responses: [
            "Les prix varient selon le service et le pays. En général entre 100 et 2 000 FCFA. Exemples : WhatsApp ~500 FCFA, Telegram ~500 FCFA, Google ~300 FCFA, Binance ~1 500 FCFA. Les prix exacts sont affichés avant chaque achat.",
          ],
        },
        /* Recharge */
        {
          test: m => /recharger|recharge|d[eé]p[oô]t|top.?up|ajouter (de l'|des |)argent/.test(m),
          responses: [
            "Pour recharger votre solde, rendez-vous dans la section « Recharger » de votre tableau de bord. Vous pouvez payer via Orange Money, MTN Mobile Money ou Wave. Le dépôt minimum est de 500 FCFA et le solde est crédité instantanément.",
            "C'est simple ! Allez dans « Recharger », entrez le montant, choisissez votre opérateur Mobile Money et suivez les instructions. Le crédit apparaît immédiatement sur votre compte.",
          ],
        },
        /* Remboursement */
        {
          test: m => /rembours|refund/.test(m),
          responses: [
            "Le remboursement est automatique lorsque Simix confirme la fin de la commande sans SMS enregistré. Le prix du numéro est alors recrédité sur votre solde Simix. Vérifiez votre historique de transactions pour confirmer.",
          ],
        },
        /* SMS / code */
        {
          test: m => /sms.*re[çc]u|sms.*arriv|code.*re[çc]u|code.*arriv|v[eé]rification/.test(m),
          responses: [
            "Le code SMS peut prendre quelques minutes à arriver. Vérifiez la section « Mes numéros » dans votre tableau de bord — le code s'affiche automatiquement dès réception. Si Simix confirme la fin de la commande sans SMS, le prix est remboursé automatiquement.",
          ],
        },
        /* Numéro pas reçu */
        {
          test: m => /num[eé]ro.*re[çc]u|num[eé]ro.*arriv|not received/.test(m),
          responses: [
            "Si vous n'avez pas reçu votre numéro, vérifiez d'abord votre tableau de bord dans la section « Mes numéros ». « En attente » signifie que Simix vérifie encore le statut final. Si la commande se termine sans SMS, le prix est remboursé automatiquement.",
          ],
        },
        /* Solde / compte */
        {
          test: m => /mon solde|mon compte|my balance|quel.*solde|combien.*solde|voir.*solde/.test(m),
          responses: [
            userContext
              ? `D'après les informations de votre compte, ${userContext.match(/Solde actuel: ([^\n]+)/)?.[1] ? "votre solde est de " + userContext.match(/Solde actuel: ([^\n]+)/)?.[1] : "votre solde est visible dans votre tableau de bord, section « Mon compte »."}`
              : "Votre solde est visible dans votre tableau de bord, en haut de l'écran. Connectez-vous à votre compte pour y accéder.",
          ],
        },
        /* Paiement mobile money */
        {
          test: m => /orange money|mtn|wave|moov|mobile money|paiement|payer/.test(m),
          responses: [
            "Simix accepte Orange Money, MTN Mobile Money, Wave et Moov Money. Lors du paiement, vous recevrez une notification push ou un code USSD selon votre opérateur pour confirmer la transaction.",
          ],
        },
        /* Compte bloqué */
        {
          test: m => /bloqu[eé]|suspendu|suspended|blocked/.test(m),
          responses: [
            "Si votre compte est bloqué ou suspendu, cela nécessite l'intervention de notre équipe. Contactez-nous directement à simixsupport@gmail.com ou via notre Telegram https://t.me/simixafrica pour débloquer votre situation rapidement.",
          ],
        },
        /* Services spécifiques */
        {
          test: m => /whatsapp|telegram|facebook|google|instagram|twitter|tiktok|snapchat|discord|signal/.test(m),
          responses: [
            "Simix supporte tous les grands services ! Pour obtenir un numéro virtuel, allez dans « Services », choisissez le service désiré, sélectionnez un pays, et le numéro vous est attribué instantanément. Le compte à rebours suit l'échéance exacte communiquée par Simix.",
          ],
        },
        /* Fonctionnement général */
        {
          test: m => /comment [cç]a marche|how it works|fonctionnement|comment utiliser|comment [cç]a fonctionne/.test(m),
          responses: [
            "C'est très simple en 4 étapes :\n1. Rechargez votre solde via Mobile Money\n2. Choisissez un service (WhatsApp, Google, etc.) et un pays\n3. Recevez un numéro avec un compte à rebours basé sur son échéance Simix\n4. Entrez ce numéro dans l'app → le code SMS arrive automatiquement dans votre tableau de bord. Si la commande se termine sans SMS, le prix est remboursé.",
          ],
        },
      ];

      /* Find best matching rule */
      const defaultGreetings: Record<string, string> = {
        fr: "Bonjour ! Je suis Simia, votre conseillère Simix. Je suis là pour vous aider ! Vous pouvez me poser des questions sur la recharge, les numéros virtuels, les codes SMS, les tarifs, ou le fonctionnement de la plateforme.",
        en: "Hello! I'm Simia, your Simix advisor. How can I help you today? You can ask me about recharging, virtual numbers, SMS codes, prices, or how the platform works.",
        es: "¡Hola! Soy Simia, tu asesora de Simix. Puedes preguntarme sobre recargas, números virtuales, códigos SMS, precios o cómo funciona la plataforma.",
        pt: "Olá! Sou a Simia, sua consultora Simix. Pode me perguntar sobre recargas, números virtuais, códigos SMS, preços ou como a plataforma funciona.",
        de: "Hallo! Ich bin Simia, Ihre Simix-Beraterin. Fragen Sie mich gerne nach Aufladen, virtuellen Nummern, SMS-Codes, Preisen oder wie die Plattform funktioniert.",
        it: "Ciao! Sono Simia, la tua consulente Simix. Chiedimi pure informazioni su ricariche, numeri virtuali, codici SMS, prezzi o come funziona la piattaforma.",
        ar: "مرحباً! أنا سيميا، مستشارتك في سيميكس. يمكنك سؤالي عن الشحن، الأرقام الافتراضية، رموز الرسائل النصية، الأسعار أو كيفية عمل المنصة.",
        zh: "您好！我是Simia，您的Simix顾问。您可以问我关于充值、虚拟号码、短信验证码、价格或平台使用方法的问题。",
        ja: "こんにちは、Simiaです。Simixのアドバイザーです。チャージ、バーチャル番号、SMSコード、料金、使い方について何でも聞いてください。",
        ko: "안녕하세요! 저는 Simix 상담원 Simia입니다. 충전, 가상 번호, SMS 코드, 요금, 플랫폼 이용 방법에 대해 무엇이든 물어보세요.",
      };
      let bestResponse = defaultGreetings[lang] ?? defaultGreetings.fr;

      for (const rule of rules) {
        if (rule.test(msgLower)) {
          const responses = rule.responses;
          bestResponse = responses[Math.floor(Math.random() * responses.length)];
          break;
        }
      }

      /* Simulate streaming: send word by word with small delays */
      const words = bestResponse.split(" ");
      for (let i = 0; i < words.length; i++) {
        const chunk = (i === 0 ? "" : " ") + words[i];
        fullResponse += chunk;
        res.write(`data: ${JSON.stringify({ content: chunk })}\n\n`);
        /* Tiny yield to keep stream flowing */
        await new Promise(r => setTimeout(r, 18));
      }

    } else if (aiProvider === "openai") {
      /* ── OpenAI streaming ── */
      /* An empty database setting must not shadow the configured Replit
         secret. The admin seed creates this row even when no DB key exists. */
      const openaiApiKey = cfgMap["openai_api_key"]?.trim()
        || process.env.OPENAI_API_KEY_DIRECT?.trim()
        || process.env.OPENAI_API_KEY?.trim()
        || "";
      const openaiModel = cfgMap["openai_model"] ?? "gpt-4o-mini";

      if (!openaiApiKey) {
        res.write(`data: ${JSON.stringify({ error: "Clé API OpenAI non configurée. Veuillez la configurer dans le panneau administrateur." })}\n\n`);
        res.end();
        return;
      }

      const flatMessages = chatMessages.map(m => ({
        role: m.role,
        content: typeof m.content === "string"
          ? m.content
          : (m.content as Array<{ type: string; text?: string }>).find(p => p.type === "text")?.text ?? "",
      }));

      const oaiRes = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        signal: AbortSignal.timeout(45_000),
        headers: {
          "Authorization": `Bearer ${openaiApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: openaiModel,
          messages: flatMessages,
          max_tokens: isNaN(maxTokens) ? 1200 : maxTokens,
          stream: true,
        }),
      });

      if (!oaiRes.ok) {
        const errText = await oaiRes.text();
        throw new Error(`OpenAI API error ${oaiRes.status}: ${errText}`);
      }

      const oaiReader = oaiRes.body!.getReader();
      const oaiDecoder = new TextDecoder();
      let oaiBuffer = "";

      while (true) {
        const { done, value } = await oaiReader.read();
        if (done) break;
        oaiBuffer += oaiDecoder.decode(value, { stream: true });
        const lines = oaiBuffer.split("\n");
        oaiBuffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;
          try {
            const parsed = JSON.parse(data);
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) {
              fullResponse += content;
              res.write(`data: ${JSON.stringify({ content })}\n\n`);
            }
          } catch { /* ignore malformed SSE chunks */ }
        }
      }
    } else {
      throw new Error(`Fournisseur IA inconnu: ${aiProvider}`);
    }

    await db.insert(supportMessagesTable).values({
      conversationId: conv.id,
      role: "assistant",
      content: fullResponse,
    });

    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (err: unknown) {
    logger.error({ err }, "[support] AI provider error");
    let userMsg = "Désolé, une erreur s'est produite. Veuillez réessayer.";
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const errorText = typeof e["message"] === "string" ? e["message"].toLowerCase() : "";
      const quotaExhausted = /insufficient_quota|credit_balance_exhausted|no credits remaining|credit balance|billing_error|quota exhausted/.test(errorText);
      const authenticationFailure = /invalid_api_key|incorrect api key|api key|401|403/.test(errorText);
      const providerTimeout = /timeout|timed out|aborted/.test(errorText);
      if (quotaExhausted) {
        userMsg = "Le crédit ou le quota OpenAI est épuisé. Le support IA sera de nouveau disponible dès que le compte OpenAI sera crédité.";
      } else if (providerTimeout) {
        userMsg = "Le service IA met trop de temps à répondre. Veuillez réessayer dans quelques instants.";
      } else if (e["status"] === 429 || errorText.includes("429")) {
        userMsg = "Le service est temporairement surchargé. Veuillez réessayer dans quelques secondes.";
      } else if (e["status"] === 400 || authenticationFailure) {
        userMsg = "Configuration IA invalide. Veuillez vérifier la clé API dans le panneau administrateur.";
      }
    }
    res.write(`data: ${JSON.stringify({ error: userMsg })}\n\n`);
    res.end();
  }
});

/* ── DELETE conversation ─────────────────────────────────── */
router.delete("/support/history/:sessionId", async (req, res): Promise<void> => {
  const { sessionId } = req.params;
  if (!sessionId || !isValidSupportSessionId(sessionId)) {
    res.status(400).json({ error: "Session ID invalide" });
    return;
  }
  const [conv] = await db
    .select()
    .from(supportConversationsTable)
    .where(eq(supportConversationsTable.sessionId, sessionId))
    .limit(1);

  if (conv) {
    if (!(await ensureSupportConversationAccess(conv, req))) {
      res.status(404).json({ error: "Conversation introuvable" });
      return;
    }
    await db.delete(supportConversationsTable).where(eq(supportConversationsTable.id, conv.id));
  }
  res.json({ success: true });
});

export default router;
