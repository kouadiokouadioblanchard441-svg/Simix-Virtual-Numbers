import { Router, type IRouter } from "express";
import { z } from "zod";
import { and, asc, desc, eq, ilike } from "drizzle-orm";
import { db, servicesTable } from "@workspace/db";
import { ListServicesQueryParams } from "@workspace/api-zod";
import { toService } from "../lib/serializers";

const router: IRouter = Router();
const ServicesQuery = ListServicesQueryParams.extend({
  search: z.string().trim().max(120).optional(),
  category: z.string().trim().max(64).optional(),
}).strict();

router.get("/services", async (req, res): Promise<void> => {
  const parsed = ServicesQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }
  const { search, category } = parsed.data;

  /* All enabled services are shown (curated + 5sim synced).
     Services with 0 availability are still listed so users can see
     the full catalogue — the frontend marks them as unavailable. */
  const baseCondition = and(
    eq(servicesTable.enabled, true),
    ...(search ? [ilike(servicesTable.name, `%${search}%`) as any] : []),
    ...(category ? [eq(servicesTable.category, category)] : []),
  );

  const rows = await db
    .select()
    .from(servicesTable)
    .where(baseCondition)
    .orderBy(asc(servicesTable.sortOrder), desc(servicesTable.available));

  res.json(rows.map(toService));
});

router.get("/services/popular", async (_req, res): Promise<void> => {
  /* Return services marked popular; if none exist, fall back to the top 12
     by available number count (so the dashboard always has content). */
  let rows = await db
    .select()
    .from(servicesTable)
    .where(eq(servicesTable.popular, true))
    .orderBy(asc(servicesTable.sortOrder))
    .limit(12);

  if (rows.length === 0) {
    rows = await db
      .select()
      .from(servicesTable)
      .where(eq(servicesTable.enabled, true))
      .orderBy(desc(servicesTable.available), asc(servicesTable.name))
      .limit(12);
  }

  res.json(rows.map(toService));
});

export default router;
