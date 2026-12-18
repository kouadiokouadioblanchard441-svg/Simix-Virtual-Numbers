/**
 * Gateway credential resolution.
 *
 * PawaPay and Clapay credentials are deliberately environment-only: production
 * secrets are managed in Plesk and must never be copied into shared database
 * rows. Non-secret settings such as API base URLs may still come from the
 * selected route or system settings.
 */
import { eq } from "drizzle-orm";
import { db, paymentGatewaysTable, systemSettingsTable } from "@workspace/db";
import type { BanffPayCredentials } from "./banffpay";
import { FeexpayClient } from "./feexpay";

export interface PawaPayCredentials {
  token: string;
  env: "sandbox" | "production";
}

export interface ClapayCredentials {
  token: string;
  baseUrl?: string;
}

export type BanffPayGatewayCredentials = BanffPayCredentials;

export interface FeexpayCredentials {
  apiKey: string;
  shopId: string;
}

export function resolveFeexpayCredentials(): FeexpayCredentials | null {
  const apiKey = process.env.FEEXPAY_API_KEY?.trim() || "";
  const shopId = process.env.FEEXPAY_SHOP_ID?.trim() || "";
  if (!apiKey || !shopId) return null;
  return { apiKey, shopId };
}

export function resolveFeexpayWebhookSecret(): string | null {
  return process.env.FEEXPAY_WEBHOOK_SECRET?.trim() || null;
}

export async function resolveFeexpayGatewayClient(gatewayId: string): Promise<FeexpayClient | null> {
  const [gateway] = await db.select({
    id: paymentGatewaysTable.id,
    slug: paymentGatewaysTable.slug,
  }).from(paymentGatewaysTable)
    .where(eq(paymentGatewaysTable.id, gatewayId))
    .limit(1);
  // Keep reconciliation available after an administrator disables new charges.
  if (!gateway || !gateway.slug.toLowerCase().includes("feexpay")) return null;
  const credentials = resolveFeexpayCredentials();
  return credentials ? new FeexpayClient(credentials.apiKey, credentials.shopId) : null;
}

export async function resolvePawaPayCredentials(): Promise<PawaPayCredentials | null> {
  const token = process.env.PAWAPAY_API_TOKEN?.trim() || null;
  const rawEnv = process.env.PAWAPAY_ENV?.trim().toLowerCase();
  const env: "sandbox" | "production" = rawEnv === "production" ? "production" : "sandbox";
  if (!token) return null;
  return { token, env };
}

export async function resolveClapayCredentials(
  routeApiUrl?: string | null,
): Promise<ClapayCredentials | null> {
  const token = process.env.CLAPAY_API_TOKEN?.trim() || null;
  if (!token) return null;
  let baseUrl: string | null = routeApiUrl?.trim() || null;

  if (!baseUrl) {
    try {
      const urlRows = await db.select().from(systemSettingsTable)
        .where(eq(systemSettingsTable.key, "clapay_base_url")).limit(1);
      baseUrl = urlRows[0]?.value?.trim() || null;
    } catch { /* non-fatal */ }
  }

  if (!baseUrl) baseUrl = process.env.CLAPAY_BASE_URL?.trim() || null;

  return { token, baseUrl: baseUrl ?? undefined };
}

/**
 * Resolve credentials from the exact non-secret gateway identity persisted
 * on a new dynamic-route deposit. Do not fall back to another gateway's
 * credentials when that selected gateway has been removed or disabled.
 */
export async function resolveClapayGatewayCredentials(
  gatewayId: string,
): Promise<ClapayCredentials | null> {
  const [gateway] = await db.select({
    id: paymentGatewaysTable.id,
    slug: paymentGatewaysTable.slug,
    apiUrl: paymentGatewaysTable.apiUrl,
    active: paymentGatewaysTable.active,
  }).from(paymentGatewaysTable)
    .where(eq(paymentGatewaysTable.id, gatewayId))
    .limit(1);

  if (!gateway || !gateway.active || !gateway.slug.toLowerCase().includes("clapay")) {
    return null;
  }
  return resolveClapayCredentials(gateway.apiUrl);
}

export async function resolveBanffPayCredentials(): Promise<BanffPayGatewayCredentials | null> {
  const baseUrl = process.env.BANFFPAY_BASE_URL?.trim() || "";
  const clientId = process.env.BANFFPAY_CLIENT_ID?.trim() || "";
  const walletId = process.env.BANFFPAY_WALLET_ID?.trim() || "";
  const banffId = process.env.BANFFPAY_BANFF_ID?.trim() || "";
  const banffSecret = process.env.BANFFPAY_BANFF_SECRET?.trim() || "";
  if (!baseUrl || !clientId || !walletId || !banffId || !banffSecret) return null;
  return { baseUrl, clientId, walletId, banffId, banffSecret };
}

export async function resolveBanffPayGatewayCredentials(
  gatewayId: string,
): Promise<BanffPayGatewayCredentials | null> {
  const [gateway] = await db.select({
    id: paymentGatewaysTable.id,
    slug: paymentGatewaysTable.slug,
  }).from(paymentGatewaysTable)
    .where(eq(paymentGatewaysTable.id, gatewayId))
    .limit(1);
  // Existing pending deposits still need authoritative reconciliation after an
  // administrator disables the gateway for new charges.
  if (!gateway || !gateway.slug.toLowerCase().includes("banffpay")) return null;
  return resolveBanffPayCredentials();
}
