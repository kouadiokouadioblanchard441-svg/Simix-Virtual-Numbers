/**
 * PaymentRouterService — intelligent dynamic payment gateway routing
 *
 * Reads `payment_routes` + `payment_gateways` from PostgreSQL.
 * Decides Clapay vs PawaPay per country + operator — zero hardcoded logic.
 * Falls back to secondary/tertiary gateway automatically on failure.
 */
import { db, mobileOperatorsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { resolvePaymentRoute, type ResolvedRoute } from "../routes/admin-payment-routing";
import { PawaPayClient, getProviderForCountry } from "./pawapay";
import { ClapayClient } from "./clapay";
import { BanffPayClient } from "./banffpay";
import { resolveBanffPayCollectionConfig } from "./banffpay-collection";
import { FeexpayClient, getFeexpayNetworkCode } from "./feexpay";
import { resolveBanffPayCredentials, resolvePawaPayCredentials, resolveClapayCredentials, resolveFeexpayCredentials, resolveFeexpayWebhookSecret } from "./gateway-credentials";
import { logger } from "./logger";

/* ── Operator slug normalizer ────────────────────────────────────────────
 * Maps raw methodSlug like "orange-money", "mtn-mobile-money", "wave" to
 * the canonical operator slug stored in mobile_operators.slug ("orange",
 * "mtn", "wave", …).
 * First checks DB for a match, then falls back to keyword extraction.
 * ───────────────────────────────────────────────────────────────────── */
const KNOWN_OPERATOR_SLUGS = [
  "mtn", "orange", "wave", "moov", "airtel", "mpesa", "free",
  "expresso", "tmoney", "togocom", "flooz", "celtiis", "djamo", "coris", "bmo", "mvola", "zamtel", "vodacom",
  "tigo", "africell", "glo", "bank_transfer_ng", "pay_with_bank_ng", "feexpay_card", "feexpay_pi_spi",
];

export function extractOperatorSlug(methodSlug: string): string {
  const s = methodSlug.toLowerCase().trim();
  if (s.replace(/[^a-z0-9]/g, "") === "om") return "orange";
  for (const slug of KNOWN_OPERATOR_SLUGS) {
    if (
      s === slug ||
      s.startsWith(slug + "-") || s.startsWith(slug + "_") ||
      s.includes("-" + slug + "-") || s.includes("_" + slug + "_") ||
      s.endsWith("-" + slug) || s.endsWith("_" + slug)
    ) {
      return slug;
    }
  }
  /* Fallback: return the first segment before any dash or underscore */
  return s.split(/[-_]/)[0] ?? s;
}

/* Lookup operator slug via DB (returns slug or null) */
async function resolveOperatorSlugFromDb(methodSlug: string): Promise<string | null> {
  const rows = await db.select({ slug: mobileOperatorsTable.slug, countryCodes: mobileOperatorsTable.countryCodes })
    .from(mobileOperatorsTable)
    .where(eq(mobileOperatorsTable.active, true));

  const s = methodSlug.toLowerCase();
  for (const op of rows) {
    const slug = op.slug;
    if (
      s === slug ||
      s.startsWith(slug + "-") || s.startsWith(slug + "_") ||
      s.includes("-" + slug) || s.includes("_" + slug)
    ) {
      return slug;
    }
  }
  return null;
}

/* ── Resolved gateway descriptors ───────────────────────────────────── */
export interface RouterResultPawaPay {
  type: "pawapay";
  client: PawaPayClient;
  gatewayId: string;
  gatewaySlug: string;
  gatewayName: string;
  routeId: string;
  priority: "primary" | "secondary" | "tertiary";
}
export interface RouterResultClapay {
  type: "clapay";
  client: ClapayClient;
  gatewayId: string;
  gatewaySlug: string;
  gatewayName: string;
  routeId: string;
  priority: "primary" | "secondary" | "tertiary";
}
export interface RouterResultBanffPay {
  type: "banffpay";
  client: BanffPayClient;
  gatewayId: string;
  gatewaySlug: string;
  gatewayName: string;
  routeId: string;
  priority: "primary" | "secondary" | "tertiary";
}
export interface RouterResultFeexpay {
  type: "feexpay";
  client: FeexpayClient;
  network: string;
  gatewayId: string;
  gatewaySlug: string;
  gatewayName: string;
  routeId: string;
  priority: "primary" | "secondary" | "tertiary";
}
export type RouterResult = RouterResultPawaPay | RouterResultClapay | RouterResultBanffPay | RouterResultFeexpay;

export class GatewayRouteUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayRouteUnavailableError";
  }
}

/* ── Build clients from server environment credentials; route URLs remain
 * non-secret gateway metadata. ── */
async function buildPawaPayClient(): Promise<PawaPayClient | null> {
  const creds = await resolvePawaPayCredentials();
  if (!creds) return null;
  return new PawaPayClient(creds.token, creds.env);
}

async function buildClapayClient(route: ResolvedRoute): Promise<ClapayClient | null> {
  const creds = await resolveClapayCredentials(route.apiUrl);
  if (!creds) return null;
  return new ClapayClient(creds.token, creds.baseUrl);
}

async function buildBanffPayClient(): Promise<BanffPayClient | null> {
  const creds = await resolveBanffPayCredentials();
  if (!creds) return null;
  return new BanffPayClient(creds);
}

function buildFeexpayClient(): FeexpayClient | null {
  const creds = resolveFeexpayCredentials();
  if (!creds || !resolveFeexpayWebhookSecret()) return null;
  return new FeexpayClient(creds.apiKey, creds.shopId);
}

/* ════════════════════════════════════════════════════════════════════
 * Main entry point — resolves which gateway handles this deposit
 * ════════════════════════════════════════════════════════════════════ */
export async function resolveGateway(
  countryCode: string,
  methodSlug: string,
  _amount?: number,
): Promise<RouterResult | null> {
  const country = countryCode.toUpperCase();

  /* 1. Determine operator slug */
  let operatorSlug: string | null = await resolveOperatorSlugFromDb(methodSlug);
  if (!operatorSlug) {
    operatorSlug = extractOperatorSlug(methodSlug);
  }

  logger.info({ country, methodSlug, operatorSlug }, "[PaymentRouter] Resolving gateway");

  /* 2. Query routing table */
  const route = await resolvePaymentRoute(country, operatorSlug, "deposit");

  if (!route) {
    logger.info({ country, operatorSlug }, "[PaymentRouter] No dynamic route found — caller should use legacy fallback");
    return null;
  }

  logger.info({ country, operatorSlug, gateway: route.gatewaySlug, priority: route.priority }, "[PaymentRouter] Route resolved");

  /* 3. Build and return the correct client */
  const slug = route.gatewaySlug.toLowerCase();

  if (slug.includes("pawapay") || slug === "pawapay") {
    const client = await buildPawaPayClient();
    if (!client) {
      logger.warn({ routeId: route.routeId }, "[PaymentRouter] PawaPay route found but no API token available");
      return null;
    }
    return { type: "pawapay", client, gatewayId: route.gatewayId, gatewaySlug: route.gatewaySlug, gatewayName: route.gatewayName, routeId: route.routeId, priority: route.priority };
  }

  if (slug.includes("clapay") || slug === "clapay") {
    const client = await buildClapayClient(route);
    if (!client) {
      logger.warn({ routeId: route.routeId }, "[PaymentRouter] Clapay route found but no API token available");
      throw new GatewayRouteUnavailableError("Configurez CLAPAY_API_TOKEN dans les variables d’environnement Plesk.");
    }
    return { type: "clapay", client, gatewayId: route.gatewayId, gatewaySlug: route.gatewaySlug, gatewayName: route.gatewayName, routeId: route.routeId, priority: route.priority };
  }

  if (slug.includes("banffpay")) {
    try {
      resolveBanffPayCollectionConfig(country, operatorSlug);
    } catch (error) {
      throw new GatewayRouteUnavailableError((error as Error).message);
    }
    const client = await buildBanffPayClient();
    if (!client) {
      logger.warn({ routeId: route.routeId }, "[PaymentRouter] BanffPay route found but environment credentials are unavailable");
      throw new GatewayRouteUnavailableError(
        "BanffPay doit être configuré dans les variables d’environnement Plesk.",
      );
    }
    return { type: "banffpay", client, gatewayId: route.gatewayId, gatewaySlug: route.gatewaySlug, gatewayName: route.gatewayName, routeId: route.routeId, priority: route.priority };
  }

  if (slug.includes("feexpay")) {
    const network = getFeexpayNetworkCode(country, operatorSlug);
    if (!network) {
      throw new GatewayRouteUnavailableError(
        `FeexPay ne prend pas en charge l'opérateur ${operatorSlug} pour ${country}.`,
      );
    }
    const client = buildFeexpayClient();
    if (!client) {
      logger.warn({ routeId: route.routeId }, "[PaymentRouter] FeexPay route found but environment credentials are unavailable");
      throw new GatewayRouteUnavailableError(
        "Configurez FEEXPAY_API_KEY, FEEXPAY_SHOP_ID et FEEXPAY_WEBHOOK_SECRET dans les variables d’environnement.",
      );
    }
    return { type: "feexpay", client, network, gatewayId: route.gatewayId, gatewaySlug: route.gatewaySlug, gatewayName: route.gatewayName, routeId: route.routeId, priority: route.priority };
  }

  logger.warn({ gatewaySlug: route.gatewaySlug }, "[PaymentRouter] Unknown gateway slug — cannot build client");
  throw new GatewayRouteUnavailableError("La passerelle sélectionnée n'est pas prise en charge.");
}

export { getProviderForCountry };
