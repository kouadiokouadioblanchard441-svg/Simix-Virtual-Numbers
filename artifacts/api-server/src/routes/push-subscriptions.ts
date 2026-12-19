import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { db, pushSubscriptionsTable } from "@workspace/db";
import { requireAuth } from "../lib/auth";
import { logger } from "../lib/logger";
import { getVapidPublicKey } from "../lib/push";

const router: IRouter = Router();
const PushSubscriptionBody = z.object({
  endpoint: z.string().url().max(2_048).refine((value) => value.startsWith("https://")),
  keys: z.object({
    p256dh: z.string().min(1).max(1_024),
    auth: z.string().min(1).max(512),
  }).strict(),
}).strict();
const PushUnsubscribeBody = z.object({
  endpoint: z.string().url().max(2_048).refine((value) => value.startsWith("https://")),
}).strict();

/* ── GET /push/vapid-public-key ────────────────────────────────────────────
 * Returns the VAPID public key so the frontend can subscribe.             */
router.get("/push/vapid-public-key", async (_req: Request, res: Response): Promise<void> => {
  const key = await getVapidPublicKey();
  if (!key) {
    res.status(503).json({ error: "Push notifications not configured." });
    return;
  }
  res.json({ publicKey: key });
});

/* ── POST /push/subscribe ──────────────────────────────────────────────────
 * Saves a push subscription for the authenticated user.
 * Body: { endpoint, keys: { p256dh, auth } }                              */
router.post("/push/subscribe", requireAuth, async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const parsed = PushSubscriptionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Subscription invalide." });
    return;
  }
  const { endpoint, keys } = parsed.data;

  const userAgent = req.headers["user-agent"] ?? null;

  await db
    .insert(pushSubscriptionsTable)
    .values({ userId: user.id, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent })
    .onConflictDoUpdate({
      target: pushSubscriptionsTable.endpoint,
      set: { userId: user.id, p256dh: keys.p256dh, auth: keys.auth, userAgent },
    });

  logger.info({ userId: user.id }, "[push] Subscription saved");
  res.json({ success: true });
});

/* ── DELETE /push/unsubscribe ──────────────────────────────────────────────
 * Removes a push subscription.
 * Body: { endpoint }                                                       */
router.delete("/push/unsubscribe", requireAuth, async (req: Request, res: Response): Promise<void> => {
  const user = req.user!;
  const parsed = PushUnsubscribeBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Endpoint manquant." });
    return;
  }
  const { endpoint } = parsed.data;

  await db
    .delete(pushSubscriptionsTable)
    .where(
      and(
        eq(pushSubscriptionsTable.endpoint, endpoint),
        eq(pushSubscriptionsTable.userId, user.id),
      ),
    );

  logger.info({ userId: user.id }, "[push] Subscription removed");
  res.json({ success: true });
});

export default router;
