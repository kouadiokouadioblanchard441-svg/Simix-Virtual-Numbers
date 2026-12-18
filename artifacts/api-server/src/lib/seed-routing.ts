/**
 * Seeds supported payment gateways, mobile operators and direct deposit routes.
 * Route rows are inserted idempotently; administrator-owned routing choices
 * are not overwritten during ordinary startup.
 */
import {
  db,
  paymentGatewaysTable,
  mobileOperatorsTable,
  paymentRoutesTable,
  paymentRouteLogsTable,
  systemSettingsTable,
} from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { logger } from "./logger";
import { FEEXPAY_ROUTE_CATALOG } from "./feexpay";
import { resolveFeexpayCredentials, resolveFeexpayWebhookSecret } from "./gateway-credentials";

interface GatewayRecord { id: string; slug: string }

async function upsertGateway(params: {
  slug: string;
  name: string;
  logoUrl?: string;
  apiUrl?: string;
  type?: string;
  supportedCountries?: string[];
  supportedOperators?: string[];
  notes?: string;
}): Promise<GatewayRecord> {
  const [existing] = await db.select({
    id: paymentGatewaysTable.id,
    supportedCountries: paymentGatewaysTable.supportedCountries,
    supportedOperators: paymentGatewaysTable.supportedOperators,
  }).from(paymentGatewaysTable)
    .where(eq(paymentGatewaysTable.slug, params.slug))
    .limit(1);

  if (existing) {
    const countries = Array.isArray(existing.supportedCountries) ? existing.supportedCountries as string[] : [];
    const operators = Array.isArray(existing.supportedOperators) ? existing.supportedOperators as string[] : [];
    const mergedCountries = [...new Set([...countries, ...(params.supportedCountries ?? [])])];
    const mergedOperators = [...new Set([...operators, ...(params.supportedOperators ?? [])])];
    if (mergedCountries.length !== countries.length || mergedOperators.length !== operators.length) {
      await db.update(paymentGatewaysTable).set({
        supportedCountries: mergedCountries,
        supportedOperators: mergedOperators,
        updatedAt: new Date(),
      }).where(eq(paymentGatewaysTable.id, existing.id));
    }
    return { id: existing.id, slug: params.slug };
  }

  const [inserted] = await db.insert(paymentGatewaysTable).values({
    name: params.name,
    slug: params.slug,
    logoUrl: params.logoUrl ?? null,
    apiUrl: params.apiUrl ?? null,
    type: params.type ?? "deposit",
    supportedCountries: params.supportedCountries ?? [],
    supportedOperators: params.supportedOperators ?? [],
    active: true,
    testMode: false,
    notes: params.notes ?? null,
  }).returning({ id: paymentGatewaysTable.id });

  logger.info({ slug: params.slug }, "[seed-routing] Gateway inserted");
  return { id: inserted.id, slug: params.slug };
}

async function upsertOperator(params: {
  slug: string;
  name: string;
  color: string;
  logoUrl?: string;
  countryCodes: string[];
  sortOrder: number;
}): Promise<void> {
  const [existing] = await db.select({ id: mobileOperatorsTable.id })
    .from(mobileOperatorsTable)
    .where(eq(mobileOperatorsTable.slug, params.slug))
    .limit(1);
  if (existing) return;

  await db.insert(mobileOperatorsTable).values({
    name: params.name,
    slug: params.slug,
    logoUrl: params.logoUrl ?? null,
    color: params.color,
    countryCodes: params.countryCodes,
    active: true,
    sortOrder: params.sortOrder,
  });
  logger.info({ slug: params.slug }, "[seed-routing] Operator inserted");
}

const CLAPAY_ROUTE_CATALOG: Array<{ countryCode: string; operatorSlug: string }> = [
  { countryCode: "CI", operatorSlug: "orange" },
  { countryCode: "CI", operatorSlug: "mtn" },
  { countryCode: "CI", operatorSlug: "wave" },
  { countryCode: "CI", operatorSlug: "moov" },
  { countryCode: "SN", operatorSlug: "orange" },
  { countryCode: "SN", operatorSlug: "wave" },
  { countryCode: "SN", operatorSlug: "free" },
  { countryCode: "CM", operatorSlug: "mtn" },
  { countryCode: "CM", operatorSlug: "orange" },
  { countryCode: "BF", operatorSlug: "orange" },
  { countryCode: "BF", operatorSlug: "moov" },
  { countryCode: "BF", operatorSlug: "wave" },
  { countryCode: "BJ", operatorSlug: "mtn" },
  { countryCode: "BJ", operatorSlug: "moov" },
  { countryCode: "ML", operatorSlug: "orange" },
  { countryCode: "ML", operatorSlug: "wave" },
  { countryCode: "GN", operatorSlug: "orange" },
  { countryCode: "GN", operatorSlug: "mtn" },
  { countryCode: "GN", operatorSlug: "free" },
  { countryCode: "NE", operatorSlug: "moov" },
  { countryCode: "TG", operatorSlug: "moov" },
];

async function seedClapayRoutes(clapayId: string, configured: boolean): Promise<void> {
  if (!configured) return;
  let seeded = 0;
  for (const route of CLAPAY_ROUTE_CATALOG) {
    await db.insert(paymentRoutesTable).values({
      ...route,
      transactionType: "deposit",
      primaryGatewayId: clapayId,
      secondaryGatewayId: null,
      tertiaryGatewayId: null,
      active: true,
      maintenanceMode: false,
      notes: "Clapay API direct; route seed",
    }).onConflictDoNothing();
    seeded++;
  }
  logger.info({ seeded }, "[seed-routing] Clapay routes seeded");
}

async function seedFeexpayRoutes(feexpayId: string, configured: boolean): Promise<void> {
  if (!configured) {
    logger.info("[seed-routing] FeexPay credentials unavailable — skipping new FeexPay routes");
    return;
  }

  const activationSettingKey = "feexpay_direct_routes_v1";
  const [activationSetting] = await db.select({ value: systemSettingsTable.value })
    .from(systemSettingsTable)
    .where(eq(systemSettingsTable.key, activationSettingKey))
    .limit(1);
  const activateExistingRoutes = activationSetting?.value !== "complete";
  let seeded = 0;
  let updated = 0;
  let hadFailure = false;
  const cardEnabled = process.env.FEEXPAY_CARD_ENABLED?.trim().toLowerCase() === "true";
  const piSpiEnabled = process.env.FEEXPAY_PI_SPI_ENABLED?.trim().toLowerCase() === "true";
  const configuredChannels = FEEXPAY_ROUTE_CATALOG.filter(channel =>
    (channel.networkCode !== "card" || cardEnabled) &&
    (channel.networkCode !== "pi_spi" || piSpiEnabled),
  );

  for (const channel of configuredChannels) {
    try {
      const [existing] = await db.select().from(paymentRoutesTable).where(and(
        eq(paymentRoutesTable.countryCode, channel.countryCode),
        eq(paymentRoutesTable.operatorSlug, channel.operatorSlug),
        eq(paymentRoutesTable.transactionType, "deposit"),
      )).limit(1);
      if (existing) {
        if (activateExistingRoutes) {
          const fallbacks = [...new Set([
            existing.primaryGatewayId,
            existing.secondaryGatewayId,
            existing.tertiaryGatewayId,
          ].filter((id): id is string => !!id && id !== feexpayId))];
          await db.update(paymentRoutesTable).set({
            primaryGatewayId: feexpayId,
            secondaryGatewayId: fallbacks[0] ?? null,
            tertiaryGatewayId: fallbacks[1] ?? null,
            active: true,
            maintenanceMode: false,
            maintenanceMessage: null,
            notes: "FeexPay direct Payin v2; Mobile Money, Nigeria bank rails, XOF card and optional PI SPI.",
            updatedAt: new Date(),
          }).where(eq(paymentRoutesTable.id, existing.id));
          await db.insert(paymentRouteLogsTable).values({
            routeId: existing.id,
            gatewayId: feexpayId,
            eventType: "route_update",
            status: "success",
            metadata: {
              source: "feexpay_direct_routes_v1",
              countryCode: channel.countryCode,
              operatorSlug: channel.operatorSlug,
              previousPrimaryGatewayId: existing.primaryGatewayId,
            },
          });
          updated++;
        }
        continue;
      }

      await db.insert(paymentRoutesTable).values({
        countryCode: channel.countryCode,
        operatorSlug: channel.operatorSlug,
        transactionType: "deposit",
        primaryGatewayId: feexpayId,
        secondaryGatewayId: null,
        tertiaryGatewayId: null,
        active: true,
        maintenanceMode: false,
        notes: "FeexPay direct Payin v2; Mobile Money, Nigeria bank rails, XOF card and optional PI SPI.",
      }).onConflictDoNothing();
      seeded++;
    } catch (error) {
      hadFailure = true;
      logger.warn(
        { countryCode: channel.countryCode, operatorSlug: channel.operatorSlug, error: (error as Error).message },
        "[seed-routing] FeexPay route seed failed",
      );
    }
  }

  if (activateExistingRoutes && !hadFailure) {
    await db.insert(systemSettingsTable).values({
      key: activationSettingKey,
      value: "complete",
      description: "FeexPay direct routes activated as primary once; later admin routing edits are preserved.",
    }).onConflictDoNothing();
  }
  logger.info({ seeded, updated, activateExistingRoutes, hadFailure }, "[seed-routing] FeexPay market routes seeded");
}

export async function seedRoutingData(): Promise<void> {
  try {
    const clapayGw = await upsertGateway({
      slug: "clapay",
      name: "Clapay",
      logoUrl: "https://clapay.net/favicon.ico",
      apiUrl: process.env.CLAPAY_BASE_URL ?? "https://nw-api.clapay.app/nowallet/api",
      type: "deposit",
      supportedCountries: ["CI", "SN", "CM", "BF", "BJ", "ML", "GN", "NE", "TG"],
      supportedOperators: ["orange", "mtn", "wave", "moov", "free"],
      notes: "Clapay — Mobile Money aggregator for West & Central Africa",
    });
    const feexpayGw = await upsertGateway({
      slug: "feexpay",
      name: "FeexPay",
      apiUrl: "https://api-v2.feexpay.me",
      type: "deposit",
      supportedCountries: ["BJ", "BF", "CI", "CG", "SN", "TG", "NG", "GW", "ML", "NE"],
      supportedOperators: ["mtn", "moov", "celtiis", "coris", "bmo", "orange", "wave", "djamo", "free", "tmoney", "bank_transfer_ng", "pay_with_bank_ng", "feexpay_card", "feexpay_pi_spi"],
      notes: "FeexPay API v2 — Mobile Money, Nigeria bank rails, XOF card and optional PI SPI (merchant activation required).",
    });

    const operators = [
      { slug: "mtn", name: "MTN Mobile Money", color: "#FFC107", sortOrder: 1, countryCodes: ["CI", "CM", "GH", "SN", "BJ", "BF", "GN", "LR", "ZA", "RW", "UG", "ZM", "MW", "SS", "NG", "CG", "CD"] },
      { slug: "orange", name: "Orange Money", color: "#FF6B00", sortOrder: 2, countryCodes: ["CI", "SN", "CM", "ML", "BF", "NE", "GN", "LR", "BI", "CF", "CD", "MG", "MA", "TN", "EG", "SL"] },
      { slug: "wave", name: "Wave", color: "#00B4FF", sortOrder: 3, countryCodes: ["CI", "SN", "BF", "ML", "GN", "GM", "UG"] },
      { slug: "moov", name: "Moov Africa", color: "#0058A3", sortOrder: 4, countryCodes: ["CI", "BJ", "BF", "ML", "NE", "TG", "CD", "GA", "MG", "GW", "MR", "CM"] },
      { slug: "airtel", name: "Airtel Money", color: "#E30613", sortOrder: 5, countryCodes: ["CM", "GH", "RW", "UG", "TZ", "ZM", "MW", "NG", "KE", "CD", "MG", "BI", "SL", "NE"] },
      { slug: "free", name: "Free Money", color: "#CC0000", sortOrder: 6, countryCodes: ["SN", "GN"] },
      { slug: "expresso", name: "Expresso", color: "#009900", sortOrder: 7, countryCodes: ["SN", "GN"] },
      { slug: "mpesa", name: "M-Pesa", color: "#00A651", sortOrder: 8, countryCodes: ["KE", "TZ", "MZ", "GH", "ZA", "CD", "RW", "ET", "MW"] },
      { slug: "vodacom", name: "Vodacom M-Pesa", color: "#E60000", sortOrder: 9, countryCodes: ["TZ", "ZA", "MZ", "CD", "MG"] },
      { slug: "vodafone", name: "Vodafone Cash", color: "#E60000", sortOrder: 10, countryCodes: ["GH", "EG"] },
      { slug: "tigo", name: "Tigo Cash", color: "#0A5FBC", sortOrder: 11, countryCodes: ["TZ", "GH", "SN"] },
      { slug: "zamtel", name: "Zamtel Kwacha", color: "#006633", sortOrder: 12, countryCodes: ["ZM"] },
      { slug: "africell", name: "Africell", color: "#0066B3", sortOrder: 13, countryCodes: ["UG", "GM", "SL", "CD"] },
      { slug: "tmoney", name: "T-Money", color: "#00AEEF", sortOrder: 14, countryCodes: ["TG"] },
      { slug: "flooz", name: "Flooz", color: "#7B2D8B", sortOrder: 15, countryCodes: ["TG", "BJ"] },
      { slug: "celtiis", name: "Celtiis Money", color: "#6B7280", sortOrder: 20, countryCodes: ["BJ"] },
      { slug: "djamo", name: "Djamo", color: "#292929", sortOrder: 21, countryCodes: ["CI"] },
      { slug: "coris", name: "Coris Money", color: "#1D4ED8", sortOrder: 22, countryCodes: ["BJ"] },
      { slug: "bmo", name: "B-MO", color: "#16A34A", sortOrder: 23, countryCodes: ["BJ"] },
      { slug: "bank_transfer_ng", name: "Nigeria Bank Transfer", color: "#166534", sortOrder: 24, countryCodes: ["NG"] },
      { slug: "pay_with_bank_ng", name: "Nigeria Pay with Bank", color: "#15803D", sortOrder: 25, countryCodes: ["NG"] },
      ...(process.env.FEEXPAY_CARD_ENABLED?.trim().toLowerCase() === "true"
        ? [{ slug: "feexpay_card", name: "FeexPay Card", color: "#1D4ED8", sortOrder: 26, countryCodes: ["BJ", "BF", "CI", "SN", "TG"] }]
        : []),
      ...(process.env.FEEXPAY_PI_SPI_ENABLED?.trim().toLowerCase() === "true"
        ? [{ slug: "feexpay_pi_spi", name: "FeexPay PI SPI", color: "#0F766E", sortOrder: 27, countryCodes: ["BJ", "BF", "CI", "GW", "ML", "NE", "SN", "TG"] }]
        : []),
      { slug: "mvola", name: "MVola", color: "#E30613", sortOrder: 16, countryCodes: ["MG"] },
      { slug: "econet", name: "EcoCash (Econet)", color: "#009900", sortOrder: 17, countryCodes: ["ZW"] },
      { slug: "tnm", name: "TNM Mpamba", color: "#003087", sortOrder: 18, countryCodes: ["MW"] },
      { slug: "unitel", name: "Unitel Money", color: "#E6001E", sortOrder: 19, countryCodes: ["AO"] },
    ];
    for (const operator of operators) await upsertOperator(operator);

    const hasClapay = Boolean(process.env.CLAPAY_API_TOKEN?.trim());
    const hasFeexpay = Boolean(resolveFeexpayCredentials() && resolveFeexpayWebhookSecret());
    logger.info({ hasClapay, hasFeexpay }, "[seed-routing] Gateway availability for route seeding");
    await seedClapayRoutes(clapayGw.id, hasClapay);
    await seedFeexpayRoutes(feexpayGw.id, hasFeexpay);
    logger.info("[seed-routing] Payment routing data seeded successfully");
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "[seed-routing] Routing seed failed (non-blocking)");
  }
}
