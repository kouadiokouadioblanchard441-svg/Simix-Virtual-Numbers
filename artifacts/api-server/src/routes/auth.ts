import { Router, type IRouter, type Response } from "express";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { eq, or } from "drizzle-orm";
import { db, usersTable, ipBlacklistTable } from "@workspace/db";
import { RegisterBody, LoginBody } from "@workspace/api-zod";
import {
  createSession,
  deleteSession,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
} from "../lib/auth";
import { toUser } from "../lib/serializers";
import { logger } from "../lib/logger";
import {
  getPersistentTemporaryLockRemaining,
  isPersistentRateLimited,
  isRateLimited,
  recordPersistentFailedAttemptAndLock,
  resetPersistentKey,
  resetPersistentTemporaryLock,
  resetKey,
  setPersistentTemporaryLock,
} from "../lib/rate-limiter";
import { assessLoginRisk, logSecurityEvent } from "../lib/fraud-detection";
import { isRegistrationEnabled, isEmailOtpEnabled } from "../lib/settings";
import { createOtp, isUserInactive } from "../lib/otp";
import { sendOtpEmail } from "../lib/email";
import { requireTurnstile } from "../middlewares/turnstile";
import { lookupIp } from "../lib/geoip";

const RegisterRequestBody = RegisterBody.extend({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(32),
  password: z.string().min(6).max(128),
  countryCode: z.string().max(8).optional(),
  email: z.string().trim().email().max(254).optional(),
  referralCode: z.string().trim().max(64).regex(/^[a-z0-9-]*$/i).optional(),
  "cf-turnstile-response": z.string().max(2_048).optional(),
}).strict();

const LoginRequestBody = LoginBody.extend({
  identifier: z.string().trim().min(1).max(120),
  password: z.string().min(1).max(128),
}).strict();
const ChangePasswordBody = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(6).max(128),
}).strict();
const RatingBody = z.object({
  score: z.number().int().min(1).max(5),
}).strict();
const AvatarBody = z.object({
  avatar: z.string().min(1).max(3_000_000),
}).strict();
const ProfileBody = z.object({
  fullName: z.string().trim().min(1).max(120).optional(),
  email: z.union([z.string().trim().email().max(254), z.literal("")]).optional(),
  username: z.string().trim().max(64).optional(),
}).strict();
const WebhookUrlBody = z.object({
  webhookUrl: z.string().max(2_048).nullable().optional(),
}).strict();
import {
  sendLoginAlert,
  sendRegisterAlert,
  sendOtpEventAlert,
  type LoginAlertData,
} from "../lib/telegram";
import { auditLog } from "../lib/audit";
import { notifySuccessfulLogin } from "../lib/login-notifications";
import {
  createLoginTwoFactorChallenge,
  getAccountSecurityStatus,
  maskEmailAddress,
  setAccountTwoFactor,
} from "../lib/account-security";

function notifyLoginAlert(data: Omit<LoginAlertData, "geo">): void {
  void (async () => {
    try {
      const geo = data.ip && data.ip !== "unknown" ? await lookupIp(data.ip) : {};
      await sendLoginAlert({ ...data, geo });
    } catch {
      /* Login alerts are non-critical and never block authentication. */
    }
  })();
}

function notifyRegistration(user: {
  id: string;
  fullName: string;
  phone: string | null;
  countryCode: string | null;
}, ip: string, userAgent: string): void {
  void (async () => {
    try {
      const geo = await lookupIp(ip);
      await sendRegisterAlert({
        userId: user.id,
        userName: user.fullName,
        userPhone: user.phone,
        countryCode: user.countryCode ?? "",
        ip,
        geo,
      });
      auditLog({
        userId: user.id,
        userName: user.fullName,
        action: "register",
        entity: "user",
        entityId: user.id,
        ip,
        userAgent,
        severity: "info",
        description: `Nouvel utilisateur inscrit: ${user.phone}`,
        notifyTelegram: false,
      });
    } catch {
      /* Registration alerts are non-critical. */
    }
  })();
}

function generateReferralCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "SX";
  for (let i = 0; i < 8; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

async function uniqueReferralCode(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateReferralCode();
    const [existing] = await db.select({ id: usersTable.id }).from(usersTable)
      .where(eq(usersTable.referralCode, code)).limit(1);
    if (!existing) return code;
  }
  return "SX" + Date.now().toString(36).toUpperCase().slice(-8);
}

const router: IRouter = Router();
const LOGIN_ACCOUNT_MAX_FAILURES = 5;
const LOGIN_ACCOUNT_LOCKOUT_MS = 10 * 60_000;

function respondWithLoginLockout(res: Response, remainingMs: number): void {
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const remainingMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  res.setHeader("Retry-After", String(retryAfterSeconds));
  res.status(429).json({
    error: `Trop de tentatives de connexion. Compte temporairement bloqué; réessayez dans ${remainingMinutes} minute${remainingMinutes > 1 ? "s" : ""}.`,
  });
}

router.post("/auth/register", requireTurnstile("register"), async (req, res): Promise<void> => {
  const ip = req.ip ?? "unknown";

  /* Check if registration is currently enabled */
  if (!(await isRegistrationEnabled())) {
    res.status(503).json({ error: "Les inscriptions sont temporairement désactivées. Réessayez plus tard." });
    return;
  }

  /* 5 registrations per hour per IP */
  if (await isPersistentRateLimited(`register:${ip}`, 5, 60 * 60_000)) {
    res.status(429).json({ error: "Trop de tentatives d'inscription. Réessayez plus tard." });
    return;
  }

  const parsed = RegisterRequestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { fullName, phone, password, countryCode, email } = parsed.data;
  const normalizedPhone = phone.replace(/\s+/g, "");

  const referralCodeInput = parsed.data.referralCode
    ? parsed.data.referralCode.trim().toUpperCase()
    : null;

  const [existing] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.phone, normalizedPhone))
    .limit(1);

  if (existing) {
    res.status(400).json({ error: "Un compte existe déjà pour ce numéro de téléphone." });
    return;
  }

  /* Resolve referrer if code provided */
  let referrerId: string | null = null;
  if (referralCodeInput) {
    const [referrer] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.referralCode, referralCodeInput))
      .limit(1);
    if (referrer) referrerId = referrer.id;
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const username = `user_${normalizedPhone.replace(/[^0-9]/g, "").slice(-6)}`;
  const safeEmail =
    email && email.trim().length > 0 ? email.trim() : `${username}@simix.site`;

  const newReferralCode = await uniqueReferralCode();

  const [user] = await db
    .insert(usersTable)
    .values({
      fullName,
      phone: normalizedPhone,
      countryCode: countryCode ?? "+225",
      passwordHash,
      username,
      email: safeEmail,
      balance: 0,
      verified: false,
      emailVerified: false,
      referralCode: newReferralCode,
      referredBy: referrerId ?? undefined,
    })
    .returning();

  if (!user) {
    res.status(500).json({ error: "Création de compte échouée" });
    return;
  }

  const session = await createSession(user.id);
  setSessionCookie(res, session.id, session.expiresAt);

  /* Skip OTP if email verification is disabled by admin */
  if (!await isEmailOtpEnabled()) {
    await db.update(usersTable).set({ emailVerified: true, lastLoginAt: new Date() }).where(eq(usersTable.id, user.id));
    notifyRegistration(user, ip, req.headers["user-agent"] ?? "");
    res.json({ user: { ...toUser(user), emailVerified: true } });
    return;
  }

  let emailDeliveryFailed = false;
  try {
    const { code: otpCode, issuanceId } = await createOtp(user.id, "email_verification");
    await sendOtpEmail(safeEmail, otpCode, "register", user.fullName, issuanceId);
  } catch (emailErr) {
    emailDeliveryFailed = true;
    logger.error({ err: emailErr }, "[auth] registration OTP email error");
    void sendOtpEventAlert({
      event: "Échec d'envoi du code",
      purpose: "Vérification d'inscription",
      userId: user.id,
      userName: user.fullName,
      email: safeEmail,
      ip: req.ip,
      detail: "Le code n'a pas pu être généré ou envoyé.",
    });
  }

  /* Telegram alert + audit log — fire-and-forget */
  notifyRegistration(user, ip, req.headers["user-agent"] ?? "");

  res.json({
    user: toUser(user),
    requiresEmailVerification: true,
    emailDeliveryFailed,
  });
});

router.post("/auth/login", requireTurnstile("login"), async (req, res): Promise<void> => {
  const ip = req.ip ?? "unknown";
  const ua = req.headers["user-agent"] ?? "";

  const parsed = LoginRequestBody.safeParse(req.body);
  if (!parsed.success) {
    const attemptedIdentifier = typeof req.body?.identifier === "string"
      ? req.body.identifier.slice(0, 120)
      : undefined;
    notifyLoginAlert({
      attemptedIdentifier,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Paramètres de connexion invalides",
    });
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { identifier, password } = parsed.data;
  const normalized = identifier.replace(/\s+/g, "");
  const normalizedLockIdentifier = normalized.toLowerCase();
  const identifierLockKey = `login_account_lock_identifier:${normalizedLockIdentifier}`;

  const identifierLockRemaining = await getPersistentTemporaryLockRemaining(identifierLockKey);
  if (identifierLockRemaining > 0) {
    respondWithLoginLockout(res, identifierLockRemaining);
    return;
  }

  /* ── Brute-force check BEFORE hitting the DB ── */
  const risk = assessLoginRisk(ip, normalized);
  if (risk.level === "dangerous") {
    notifyLoginAlert({
      userName: "Tentative suspecte",
      attemptedIdentifier: normalized,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Trop de tentatives détectées",
    });
    await logSecurityEvent({
      eventType: "brute_force_detected",
      severity: "critical",
      ip,
      userAgent: ua,
      details: { identifier: normalized, reasons: risk.reasons },
      riskScore: risk.score,
    });
    res.status(429).json({
      error: "Trop de tentatives de connexion. Compte temporairement bloqué pendant 15 minutes.",
    });
    return;
  }

  const [user] = await db
    .select()
    .from(usersTable)
    .where(
      or(eq(usersTable.phone, normalized), eq(usersTable.username, normalized)),
    )
    .limit(1);

  if (!user) {
    /* Record failed attempt */
    isRateLimited(`login_fail_ip:${ip}`, 99999, 15 * 60_000);
    isRateLimited(`login_fail_user:${normalized}`, 99999, 15 * 60_000);
    const lockTriggered = await recordPersistentFailedAttemptAndLock(
      `login_account_attempt_identifier:${normalizedLockIdentifier}`,
      identifierLockKey,
      LOGIN_ACCOUNT_MAX_FAILURES,
      LOGIN_ACCOUNT_LOCKOUT_MS,
    );
    notifyLoginAlert({
      userName: "Compte introuvable",
      attemptedIdentifier: normalized,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Identifiants invalides",
    });
    if (lockTriggered) {
      respondWithLoginLockout(res, LOGIN_ACCOUNT_LOCKOUT_MS);
    } else {
      res.status(401).json({ error: "Identifiants invalides" });
    }
    return;
  }

  /* Blocked user check */
  if (user.status === "Bloqué") {
    notifyLoginAlert({
      userId: user.id,
      userName: user.fullName,
      userPhone: user.phone,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Compte suspendu",
    });
    res.status(403).json({
      error: "Votre compte a été suspendu.",
      reason: user.blockedReason ?? "Activité suspecte détectée",
    });
    return;
  }

  const accountLockKey = `login_account_lock_user:${user.id}`;
  const accountLockRemaining = await getPersistentTemporaryLockRemaining(accountLockKey);
  if (accountLockRemaining > 0) {
    respondWithLoginLockout(res, accountLockRemaining);
    return;
  }

  if (!user.passwordHash) {
    notifyLoginAlert({
      userId: user.id,
      userName: user.fullName,
      userPhone: user.phone,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Ce compte utilise la connexion Google",
    });
    res.status(401).json({
      error: "Ce compte utilise la connexion Google. Veuillez vous connecter avec Google.",
    });
    return;
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    isRateLimited(`login_fail_ip:${ip}`, 99999, 15 * 60_000);
    isRateLimited(`login_fail_user:${normalized}`, 99999, 15 * 60_000);
    const lockTriggered = await recordPersistentFailedAttemptAndLock(
      `login_account_attempt_user:${user.id}`,
      accountLockKey,
      LOGIN_ACCOUNT_MAX_FAILURES,
      LOGIN_ACCOUNT_LOCKOUT_MS,
    );
    if (lockTriggered) {
      await setPersistentTemporaryLock(identifierLockKey, LOGIN_ACCOUNT_LOCKOUT_MS);
    }

    if (risk.level === "suspicious") {
      await logSecurityEvent({
        userId: user.id,
        eventType: "login_failed_suspicious",
        severity: "medium",
        ip,
        userAgent: ua,
        details: { reasons: risk.reasons },
        riskScore: risk.score,
      });
    }
    notifyLoginAlert({
      userId: user.id,
      userName: user.fullName,
      userPhone: user.phone,
      ip,
      userAgent: ua,
      success: false,
      failReason: "Mot de passe incorrect",
    });
    if (lockTriggered) {
      respondWithLoginLockout(res, LOGIN_ACCOUNT_LOCKOUT_MS);
    } else {
      res.status(401).json({ error: "Identifiants invalides" });
    }
    return;
  }

  /* Success — reset fail counters */
  resetKey(`login_fail_ip:${ip}`);
  resetKey(`login_fail_user:${normalized}`);
  await resetPersistentKey(`login_account_attempt_user:${user.id}`);
  await resetPersistentKey(`login_account_attempt_identifier:${normalizedLockIdentifier}`);
  await resetPersistentTemporaryLock(accountLockKey);
  await resetPersistentTemporaryLock(identifierLockKey);

  let accountSecurity;
  try {
    accountSecurity = await getAccountSecurityStatus(user.id);
  } catch (securityErr) {
    logger.error({ err: securityErr, userId: user.id }, "[auth] Cannot load account security settings");
    res.status(503).json({ error: "Impossible de vérifier la sécurité du compte. Réessayez plus tard." });
    return;
  }

  if (accountSecurity.available && accountSecurity.twoFactorEnabled) {
    if (!user.emailVerified) {
      res.status(403).json({ error: "L'adresse e-mail du compte doit être confirmée avant la connexion." });
      return;
    }

    const twoFactorLockRemaining = await getPersistentTemporaryLockRemaining(
      `login_2fa_lock_user:${user.id}`,
    );
    if (twoFactorLockRemaining > 0) {
      respondWithLoginLockout(res, twoFactorLockRemaining);
      return;
    }

    try {
      const challenge = await createLoginTwoFactorChallenge(user.id);
      if (!challenge) {
        res.status(503).json({ error: "La vérification 2FA a changé. Recommencez la connexion." });
        return;
      }
      await sendOtpEmail(
        user.email,
        challenge.code,
        "two_factor",
        user.fullName,
        challenge.challengeId,
      );
      res.json({
        requiresTwoFactor: true,
        challengeId: challenge.challengeId,
        maskedEmail: maskEmailAddress(user.email),
      });
    } catch (emailErr) {
      logger.error({ err: emailErr, userId: user.id }, "[auth] Two-factor email could not be sent");
      res.status(503).json({ error: "Impossible d'envoyer le code de connexion. Réessayez." });
    }
    return;
  }

  const session = await createSession(user.id);
  setSessionCookie(res, session.id, session.expiresAt);

  const otpEnabled = await isEmailOtpEnabled();

  /* Check if email is not yet verified */
  if (!user.emailVerified) {
    if (!otpEnabled) {
      /* OTP disabled — auto-verify the account and proceed normally */
      await db.update(usersTable).set({ emailVerified: true, lastLoginAt: new Date() }).where(eq(usersTable.id, user.id));
      res.json({ user: { ...toUser(user), emailVerified: true } });
      return;
    }
    let emailDeliveryFailed = false;
    try {
      const { code: otpCode, issuanceId } = await createOtp(user.id, "email_verification");
      await sendOtpEmail(user.email, otpCode, "register", user.fullName, issuanceId);
    } catch (emailErr) {
      emailDeliveryFailed = true;
      logger.error({ err: emailErr }, "[auth] email verification OTP error");
      void sendOtpEventAlert({
        event: "Échec d'envoi du code",
        purpose: "Vérification de l'adresse email",
        userId: user.id,
        userName: user.fullName,
        email: user.email,
        ip,
        detail: "Le code n'a pas pu être généré ou envoyé.",
      });
    }
    res.json({
      user: toUser(user),
      requiresEmailVerification: true,
      emailDeliveryFailed,
    });
    return;
  }

  /* Check inactivity (10+ days) — also skip if OTP disabled */
  if (otpEnabled && isUserInactive(user.lastLoginAt ?? null)) {
    try {
      const { code: otpCode, issuanceId } = await createOtp(user.id, "inactivity_check");
      await sendOtpEmail(user.email, otpCode, "inactivity", user.fullName, issuanceId);
    } catch (emailErr) {
      logger.error({ err: emailErr }, "[auth] inactivity OTP email error");
      void sendOtpEventAlert({
        event: "Échec d'envoi du code",
        purpose: "Contrôle d'inactivité",
        userId: user.id,
        userName: user.fullName,
        email: user.email,
        ip,
        detail: "Le code n'a pas pu être généré ou envoyé.",
      });
    }
    res.json({ user: toUser(user), requiresInactivityCheck: true });
    return;
  }

  /* Normal login — update last login timestamp + log history */
  await db.update(usersTable).set({ lastLoginAt: new Date() }).where(eq(usersTable.id, user.id));

  /* Géolocalisation + Telegram + historique — fire-and-forget */
  notifySuccessfulLogin(user, ip, ua);

  res.json({ user: toUser(user) });
});

router.post("/auth/logout", async (req, res): Promise<void> => {
  if (req.sessionId) await deleteSession(req.sessionId);
  clearSessionCookie(res);
  res.json({ success: true });
});

router.patch("/auth/me/password", requireAuth, async (req, res): Promise<void> => {
  const parsed = ChangePasswordBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Le nouveau mot de passe doit contenir au moins 6 caractères" });
    return;
  }
  const { currentPassword, newPassword } = parsed.data;
  const user = req.user!;
  if (!user.passwordHash) {
    res.status(400).json({ error: "Impossible de changer le mot de passe pour ce compte" });
    return;
  }
  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) {
    res.status(401).json({ error: "Mot de passe actuel incorrect" });
    return;
  }
  const newHash = await bcrypt.hash(newPassword, 10);
  await db.update(usersTable).set({ passwordHash: newHash }).where(eq(usersTable.id, user.id));
  auditLog({
    userId: user.id,
    userName: user.fullName,
    action: "password_change",
    entity: "user",
    entityId: user.id,
    ip: req.ip ?? "unknown",
    userAgent: req.headers["user-agent"] ?? "",
    severity: "warning",
    description: `Changement de mot de passe: ${user.phone}`,
    notifyTelegram: true,
  });
  res.json({ success: true });
});

router.post("/ratings", requireAuth, async (req, res): Promise<void> => {
  const parsed = RatingBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Note invalide (1-5 requis)" });
    return;
  }
  const { score } = parsed.data;
  res.json({ success: true, score });
});

router.patch("/auth/me/avatar", requireAuth, async (req, res): Promise<void> => {
  const parsed = AvatarBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Avatar requis" });
    return;
  }
  const { avatar } = parsed.data;
  const isDataUrl = avatar.startsWith("data:image/");
  const isHttps = avatar.startsWith("https://");
  if (!isDataUrl && !isHttps) {
    res.status(400).json({ error: "Format invalide. Utilisez une image ou URL HTTPS." });
    return;
  }
  if (isDataUrl && avatar.length > 3_000_000) {
    res.status(400).json({ error: "Image trop grande (max 2MB)" });
    return;
  }
  const [user] = await db
    .update(usersTable)
    .set({ avatar })
    .where(eq(usersTable.id, req.user!.id))
    .returning();
  if (!user) { res.status(404).json({ error: "Utilisateur non trouvé" }); return; }
  res.json({ avatar: user.avatar });
});

router.patch("/auth/me/profile", requireAuth, async (req, res): Promise<void> => {
  const parsed = ProfileBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Paramètres de profil invalides." });
    return;
  }
  const { fullName, email, username } = parsed.data;
  const updates: Record<string, unknown> = {};
  if (fullName && typeof fullName === "string") updates.fullName = fullName.trim();
  const nextEmail = typeof email === "string" && email.includes("@")
    ? email.trim().toLowerCase()
    : null;
  const emailChanged = Boolean(nextEmail && nextEmail !== req.user!.email.toLowerCase());
  if (emailChanged && nextEmail) {
    updates.email = nextEmail;
    updates.emailVerified = false;
  }
  if (username && typeof username === "string") {
    const clean = username.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (clean.length >= 3) updates.username = clean;
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Aucun champ valide à mettre à jour" });
    return;
  }
  try {
    const [user] = await db
      .update(usersTable)
      .set(updates as any)
      .where(eq(usersTable.id, req.user!.id))
      .returning();
    if (!user) { res.status(404).json({ error: "Utilisateur non trouvé" }); return; }
    if (emailChanged) {
      try {
        await setAccountTwoFactor(user.id, false);
      } catch (securityErr) {
        const { logger } = await import("../lib/logger");
        logger.error(
          { err: securityErr, userId: user.id },
          "[profile] Email changed but two-factor settings could not be updated",
        );
        res.status(503).json({
          error: "L'adresse a été modifiée, mais les réglages de sécurité doivent être rétablis par le serveur.",
        });
        return;
      }
    }
    res.json({ user: toUser(user) });
  } catch (err: unknown) {
    /* Drizzle 0.45+ wraps pg errors in DrizzleQueryError — the raw pg error
     * is at err.cause. We check both levels to be safe. */
    const pgErr = (err as any)?.cause ?? err;
    const pgCode: string = pgErr?.code ?? "";
    const pgDetail: string = pgErr?.detail ?? "";
    if (pgCode === "23505") {
      if (pgDetail.includes("username")) {
        res.status(409).json({ error: "Ce nom d'utilisateur est déjà pris. Veuillez en choisir un autre." });
      } else if (pgDetail.includes("email")) {
        res.status(409).json({ error: "Cette adresse e-mail est déjà utilisée par un autre compte." });
      } else {
        res.status(409).json({ error: "Ces informations sont déjà utilisées par un autre compte." });
      }
      return;
    }
    /* Any other DB error — log it but never expose raw SQL to the client */
    const { logger } = await import("../lib/logger");
    logger.error({ err }, "[profile] Unexpected error updating user profile");
    res.status(500).json({ error: "Une erreur est survenue lors de la mise à jour du profil. Réessayez." });
  }
});

router.get("/auth/me", requireAuth, async (req, res): Promise<void> => {
  const user = req.user!;
  const allTx = await db
    .select()
    .from(
      (await import("@workspace/db")).transactionsTable,
    )
    .where(eq((await import("@workspace/db")).transactionsTable.userId, user.id));
  const totalSpent = allTx
    .filter((t) => t.type === "purchase" && t.status === "completed")
    .reduce((sum: number, t) => sum + t.amount, 0);
  res.json(toUser(user, { totalSpent, transactionsCount: allTx.length }));
});

/* ─── API Key management ─────────────────────────────────────────────── */

function generateApiKey(): string {
  return "simix_" + crypto.randomBytes(24).toString("hex");
}

router.get("/auth/me/api-key", requireAuth, async (req, res): Promise<void> => {
  let user = req.user!;
  if (!user.apiKey) {
    const newKey = generateApiKey();
    const [updated] = await db
      .update(usersTable)
      .set({ apiKey: newKey })
      .where(eq(usersTable.id, user.id))
      .returning();
    user = updated;
  }
  res.json({ apiKey: user.apiKey });
});

router.post("/auth/me/api-key/regenerate", requireAuth, async (req, res): Promise<void> => {
  const newKey = generateApiKey();
  const [updated] = await db
    .update(usersTable)
    .set({ apiKey: newKey })
    .where(eq(usersTable.id, req.user!.id))
    .returning();
  res.json({ apiKey: updated.apiKey });
});

/* ─── Webhook URL management ─────────────────────────────────────────── */

router.get("/auth/me/webhook", requireAuth, async (req, res): Promise<void> => {
  res.json({ webhookUrl: req.user!.webhookUrl ?? null });
});

router.patch("/auth/me/webhook", requireAuth, async (req, res): Promise<void> => {
  const parsed = WebhookUrlBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "URL webhook invalide" });
    return;
  }
  const { webhookUrl } = parsed.data;

  if (webhookUrl) {
    try {
      const url = new URL(webhookUrl);
      if (!["http:", "https:"].includes(url.protocol)) {
        res.status(400).json({ error: "URL invalide — utilisez http:// ou https://" });
        return;
      }
    } catch {
      res.status(400).json({ error: "URL webhook invalide" });
      return;
    }
  }

  const [updated] = await db
    .update(usersTable)
    .set({ webhookUrl: webhookUrl?.trim() || null })
    .where(eq(usersTable.id, req.user!.id))
    .returning();

  res.json({ webhookUrl: updated.webhookUrl ?? null });
});

router.post("/auth/me/webhook/test", requireAuth, async (req, res): Promise<void> => {
  const user = req.user!;
  const webhookUrl = user.webhookUrl;

  if (!webhookUrl) {
    res.status(400).json({ error: "Aucune URL webhook configurée" });
    return;
  }

  const payload = {
    event: "webhook.test",
    timestamp: new Date().toISOString(),
    data: {
      message: "Ceci est un événement de test envoyé depuis votre panel Simix.",
      userId: user.id,
    },
  };

  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac("sha256", user.apiKey ?? "no-key")
    .update(body)
    .digest("hex");

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const r = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Simix-Signature": signature,
        "X-Simix-Event": "webhook.test",
        "User-Agent": "Simix-Webhook/1.0",
      },
      body,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (r.ok || (r.status >= 200 && r.status < 300)) {
      res.json({ ok: true, status: r.status });
    } else {
      res.status(422).json({ error: `Serveur webhook a répondu ${r.status}` });
    }
  } catch (err: any) {
    if (err?.name === "AbortError") {
      res.status(408).json({ error: "Timeout — votre serveur n'a pas répondu dans les 8 secondes" });
    } else {
      res.status(502).json({ error: "Impossible de joindre l'URL webhook" });
    }
  }
});

export default router;
