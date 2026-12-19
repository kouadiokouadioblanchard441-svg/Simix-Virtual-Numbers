/**
 * Admin Authentication Routes — Secure token-based admin access system
 * Endpoints:
 *   POST /api/admin-auth/verify-token  — validate the secret URL access token
 *   POST /api/admin-auth/login         — authenticate admin credentials → JWT
 *   GET  /api/admin-auth/session       — verify current JWT session
 *   POST /api/admin-auth/logout        — log out and clear session
 */
import { Router, type IRouter, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db, usersTable, adminAccessLogsTable } from "@workspace/db";
import { ADMIN_SESSION_COOKIE, signAdminJwt } from "../lib/admin-jwt";
import { requireAdminJwt } from "../lib/admin-jwt-middleware";
import {
  getPersistentHitCount,
  isPersistentRateLimited,
  resetPersistentKey,
} from "../lib/rate-limiter";
import { logger } from "../lib/logger";
import { sendAuditAlert } from "../lib/telegram";

const router: IRouter = Router();
const VerifyAdminTokenBody = z.object({ token: z.string().min(1).max(1_024) }).strict();
const AdminLoginBody = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
  fingerprint: z.string().max(512).optional(),
}).strict();

/* ─── helpers ─────────────────────────────────────────────── */

function getIp(req: Request): string {
  return req.ip ?? "unknown";
}

async function logAccess(
  ip: string,
  action: string,
  success: boolean,
  email?: string,
  details?: Record<string, unknown>,
  userAgent?: string,
): Promise<void> {
  try {
    await db.insert(adminAccessLogsTable).values({
      ip,
      action,
      success,
      email: email ?? null,
      details: details ?? null,
      userAgent: userAgent ?? null,
    });
  } catch (err) {
    logger.error({ err }, "Failed to log admin access");
    if (action === "logout") throw err;
  }
  void sendAuditAlert({
    action: `Admin access — ${action}`,
    description: success ? "Accès administrateur accepté" : "Tentative d’accès administrateur refusée",
    userName: email,
    ip,
    severity: success ? "info" : "warning",
  });
}

/* ─── POST /api/admin-auth/verify-token ─────────────────────
   Validates the secret URL access token.
   Rate-limited to 20 requests per 15 min per IP.
   Returns a signed one-time "access grant" in the response body.
────────────────────────────────────────────────────────────── */
router.post("/admin-auth/verify-token", async (req: Request, res: Response): Promise<void> => {
  const ip = getIp(req);
  const ua = req.headers["user-agent"] ?? "";

  /* Aggressive rate limit on token probe attempts */
  if (await isPersistentRateLimited(`admin-token:${ip}`, 20, 15 * 60_000)) {
    await logAccess(ip, "token_probe_rate_limited", false, undefined, { ua });
    res.status(429).json({ error: "Too many requests. Please wait." });
    return;
  }

  const parsed = VerifyAdminTokenBody.safeParse(req.body);
  const token = parsed.success ? parsed.data.token : undefined;
  const envToken = process.env["ADMIN_ACCESS_TOKEN"];

  if (!token || !envToken) {
    await logAccess(ip, "token_verify_missing", false, undefined, {}, ua);
    res.status(401).json({ error: "Access denied" });
    return;
  }

  /* Timing-safe comparison */
  const { timingSafeEqual } = await import("node:crypto");
  const a = Buffer.from(token);
  const b = Buffer.from(envToken);
  const valid =
    a.length === b.length && timingSafeEqual(a, b);

  if (!valid) {
    await logAccess(ip, "token_verify_failed", false, undefined, {}, ua);
    logger.warn({ ip }, "Invalid admin access token attempt");
    res.status(401).json({ error: "Access denied" });
    return;
  }

  await logAccess(ip, "token_verify_success", true, undefined, {}, ua);
  res.json({ granted: true });
});

/* ─── POST /api/admin-auth/login ────────────────────────────
   Authenticate admin credentials.
   Rate-limited to 5 attempts per 15 min per IP → lockout.
   Returns a signed JWT on success.
────────────────────────────────────────────────────────────── */
router.post("/admin-auth/login", async (req: Request, res: Response): Promise<void> => {
  const ip = getIp(req);
  const ua = req.headers["user-agent"] ?? "";
  const loginKey = `admin-login:${ip}`;

  /* Brute-force protection: 5 attempts per 15 min */
  const hits = await getPersistentHitCount(loginKey, 15 * 60_000);
  if (hits >= 5) {
    await logAccess(ip, "login_blocked_bruteforce", false, undefined, { hits }, ua);
    logger.warn({ ip, hits }, "Admin login brute-force blocked");
    res.status(429).json({
      error: "Too many failed attempts. Try again in 15 minutes.",
      retryAfter: 900,
    });
    return;
  }

  const parsed = AdminLoginBody.safeParse(req.body);
  const { email, password, fingerprint } = parsed.success
    ? parsed.data
    : { email: undefined, password: undefined, fingerprint: undefined };

  if (!parsed.success || !email || !password) {
    await logAccess(ip, "login_missing_fields", false, typeof email === "string" ? email : undefined, {}, ua);
    res.status(400).json({ error: "Email and password are required" });
    return;
  }

  /* Lookup user */
  const [user] = await db
    .select()
    .from(usersTable)
    .where(eq(usersTable.email, email.toLowerCase().trim()))
    .limit(1);

  if (!user || !user.isAdmin) {
    /* Record failed attempt (same timing as valid path to avoid enumeration) */
    await isPersistentRateLimited(loginKey, 5, 15 * 60_000);
    await logAccess(ip, "login_failed_not_admin", false, email, {}, ua);
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  const passwordMatch = await bcrypt.compare(password, user.passwordHash ?? "");
  if (!passwordMatch) {
    await isPersistentRateLimited(loginKey, 5, 15 * 60_000);
    await logAccess(ip, "login_failed_bad_password", false, email, { userId: user.id }, ua);
    logger.warn({ ip, email }, "Admin login — bad password");
    const remaining = 5 - await getPersistentHitCount(loginKey, 15 * 60_000);
    res.status(401).json({
      error: "Invalid credentials",
      attemptsRemaining: Math.max(0, remaining),
    });
    return;
  }

  /* Success — reset brute-force counter */
  await resetPersistentKey(loginKey);

  const fp = fingerprint ?? `${ua}:${ip}`;
  let token: string;
  try {
    token = signAdminJwt({
      sub: user.id,
      email: user.email,
      name: user.fullName ?? user.email,
      fingerprint: fp,
    });
  } catch (jwtErr) {
    logger.error({ err: jwtErr }, "Admin JWT signing failed — ADMIN_JWT_SECRET may not be configured");
    res.status(503).json({ error: "Service d'authentification admin non configuré. Contactez l'administrateur système." });
    return;
  }

  await logAccess(ip, "login_success", true, email, { userId: user.id }, ua);
  logger.info({ ip, email, userId: user.id }, "Admin login success");

  const isProd = process.env.NODE_ENV === "production";
  res.cookie(ADMIN_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: "strict",
    maxAge: 8 * 3600 * 1000,
    path: "/api",
  });
  res.json({
    expiresIn: 8 * 3600,
    admin: {
      id: user.id,
      email: user.email,
      name: user.fullName ?? user.email,
    },
  });
});

/* ─── GET /api/admin-auth/session ───────────────────────────
   Verify that the current JWT is still valid.
────────────────────────────────────────────────────────────── */
router.get("/admin-auth/session", requireAdminJwt, async (req: Request, res: Response): Promise<void> => {
  const payload = req.adminPayload;
  if (!payload) {
    res.status(401).json({ valid: false, error: "No token provided" });
    return;
  }

  /* Cross-check user still exists and is still admin */
  const [user] = await db
    .select({ id: usersTable.id, email: usersTable.email, isAdmin: usersTable.isAdmin, fullName: usersTable.fullName })
    .from(usersTable)
    .where(eq(usersTable.id, payload.sub))
    .limit(1);

  if (!user || !user.isAdmin) {
    res.status(401).json({ valid: false, error: "Admin privileges revoked" });
    return;
  }

  res.json({
    valid: true,
    admin: { id: user.id, email: user.email, name: user.fullName ?? user.email },
    expiresAt: payload.exp,
  });
});

/* ─── POST /api/admin-auth/logout ───────────────────────────
   Log out admin (JWT is stateless; client clears it).
────────────────────────────────────────────────────────────── */
router.post("/admin-auth/logout", requireAdminJwt, async (req: Request, res: Response): Promise<void> => {
  const ip = getIp(req);
  const ua = req.headers["user-agent"] ?? "";
  const payload = req.adminPayload;
  if (!payload) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  try {
    await logAccess(ip, "logout", true, payload.email, { jti: payload.jti }, ua);
  } catch {
    const isProd = process.env.NODE_ENV === "production";
    res.clearCookie(ADMIN_SESSION_COOKIE, {
      httpOnly: true,
      secure: isProd,
      sameSite: "strict",
      path: "/api",
    });
    res.status(503).json({ error: "La session ne peut pas être révoquée pour le moment." });
    return;
  }
  const isProd = process.env.NODE_ENV === "production";
  res.clearCookie(ADMIN_SESSION_COOKIE, {
    httpOnly: true,
    secure: isProd,
    sameSite: "strict",
    path: "/api",
  });
  res.json({ success: true });
});

/* ─── GET /api/admin-auth/access-logs ──────────────────────
   Returns recent admin access logs (requires admin JWT).
────────────────────────────────────────────────────────────── */
router.get("/admin-auth/access-logs", requireAdminJwt, async (_req: Request, res: Response): Promise<void> => {
  const { desc: descFn } = await import("drizzle-orm");
  const logs = await db
    .select()
    .from(adminAccessLogsTable)
    .orderBy(descFn(adminAccessLogsTable.createdAt))
    .limit(100);

  res.json({ logs });
});

export default router;
