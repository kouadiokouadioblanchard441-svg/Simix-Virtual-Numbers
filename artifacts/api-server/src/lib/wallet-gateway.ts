import { and, eq, sql } from "drizzle-orm";
import {
  db,
  mobileOperatorsTable,
} from "@workspace/db";
import { ClapayClient } from "./clapay";
import { BanffPayClient } from "./banffpay";
import { FeexpayClient } from "./feexpay";
import { GatewayRouteUnavailableError, resolveGateway, type RouterResult } from "./payment-router";
import {
  resolveBanffPayCredentials,
  resolveBanffPayGatewayCredentials,
  resolveClapayCredentials,
  resolveClapayGatewayCredentials,
} from "./gateway-credentials";
import { matchesMobileOperatorMethod } from "./wallet-payment-classification";

export async function getClapayClient(gatewayConfigId?: string | null): Promise<{ client: ClapayClient } | null> {
  const creds = gatewayConfigId
    ? await resolveClapayGatewayCredentials(gatewayConfigId)
    : await resolveClapayCredentials();
  if (!creds) return null;
  return { client: new ClapayClient(creds.token, creds.baseUrl) };
}

export async function getBanffPayClient(gatewayConfigId?: string | null): Promise<{ client: BanffPayClient } | null> {
  const creds = gatewayConfigId
    ? await resolveBanffPayGatewayCredentials(gatewayConfigId)
    : await resolveBanffPayCredentials();
  if (!creds) return null;
  return { client: new BanffPayClient(creds) };
}

type ResolvedWalletGateway = {
  gateway: "clapay" | "banffpay" | "feexpay" | null;
  clapayCtx: { client: ClapayClient } | null;
  banffPayCtx: { client: BanffPayClient } | null;
  feexpayCtx: { client: FeexpayClient; network: string } | null;
  gatewayConfigId: string | null;
  routingSource: "dynamic" | "legacy";
  unavailableReason: string | null;
};

export async function resolveWalletGateway(countryCode: string, methodSlug: string, amountXof: number): Promise<ResolvedWalletGateway> {
  let clapayCtx: ResolvedWalletGateway["clapayCtx"] = null;
  let banffPayCtx: ResolvedWalletGateway["banffPayCtx"] = null;
  let feexpayCtx: ResolvedWalletGateway["feexpayCtx"] = null;
  let gatewayConfigId: string | null = null;
  let gateway: ResolvedWalletGateway["gateway"] = null;
  let routingSource: ResolvedWalletGateway["routingSource"] = "legacy";

  let dynamicRoute: RouterResult | null;
  try {
    dynamicRoute = await resolveGateway(countryCode, methodSlug, amountXof);
  } catch (error) {
    if (!(error instanceof GatewayRouteUnavailableError)) throw error;
    return {
      gateway: null,
      clapayCtx: null,
      banffPayCtx: null,
      feexpayCtx: null,
      gatewayConfigId: null,
      routingSource: "dynamic",
      unavailableReason: error.message,
    };
  }
  if (dynamicRoute) {
    routingSource = "dynamic";
    if (dynamicRoute.type === "clapay") {
      clapayCtx = { client: dynamicRoute.client };
      gateway = "clapay";
    } else if (dynamicRoute.type === "feexpay") {
      feexpayCtx = { client: dynamicRoute.client, network: dynamicRoute.network };
      gateway = "feexpay";
    } else {
      banffPayCtx = { client: dynamicRoute.client };
      gateway = "banffpay";
    }
    gatewayConfigId = dynamicRoute.gatewayId;
  }

  if (!gateway) {
    clapayCtx = await getClapayClient();
    if (clapayCtx) gateway = "clapay";
  }

  return { gateway, clapayCtx, banffPayCtx, feexpayCtx, gatewayConfigId, routingSource, unavailableReason: null };
}

export async function getEnabledMobileOperator(methodSlug: string, methodName: string, countryCode: string) {
  const operators = await db.select().from(mobileOperatorsTable)
    .where(and(
      eq(mobileOperatorsTable.active, true),
      sql`${mobileOperatorsTable.countryCodes} @> ${JSON.stringify([countryCode.toUpperCase()])}::jsonb`,
    ));
  return operators.find(operator =>
    matchesMobileOperatorMethod(methodSlug, methodName, operator.slug, operator.name),
  ) ?? null;
}