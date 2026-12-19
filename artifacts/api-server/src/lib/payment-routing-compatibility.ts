import { isSupportedBanffPayCollectionRoute } from "./banffpay-collection";
import { getFeexpayNetworkCode } from "./feexpay";

export interface RouteGatewayOption {
  id: string;
  slug: string;
  type: string;
  active: boolean;
  supportedCountries?: unknown;
  supportedOperators?: unknown;
}

export function getGatewayRouteCompatibilityError(input: {
  countryCode: string;
  operatorSlug: string;
  transactionType: string;
  gateway: Pick<RouteGatewayOption, "slug" | "type" | "supportedCountries" | "supportedOperators">;
}): string | null {
  const countryCode = input.countryCode.trim().toUpperCase();
  const operatorSlug = input.operatorSlug.trim().toLowerCase();
  const gatewaySlug = input.gateway.slug.trim().toLowerCase();

  if (!["clapay", "banffpay", "feexpay"].includes(gatewaySlug)) {
    return "Cette passerelle n’a pas d’intégration de paiement disponible.";
  }
  if (!["deposit", "withdrawal"].includes(input.transactionType)) {
    return "Le type de transaction doit être un dépôt ou un retrait.";
  }
  if (
    gatewaySlug !== "clapay" &&
    input.transactionType !== "deposit"
  ) {
    return `${input.gateway.slug} ne prend en charge que les dépôts.`;
  }
  if (
    input.gateway.type !== "both" &&
    input.gateway.type !== input.transactionType
  ) {
    return `${input.gateway.slug} n’est pas configuré pour ce type de transaction.`;
  }
  const supportedCountries = Array.isArray(input.gateway.supportedCountries)
    ? input.gateway.supportedCountries.map(value => String(value).trim().toUpperCase())
    : [];
  if (supportedCountries.length > 0 && !supportedCountries.includes(countryCode)) {
    return `${input.gateway.slug} n’est pas configuré pour le pays ${countryCode}.`;
  }
  const supportedOperators = Array.isArray(input.gateway.supportedOperators)
    ? input.gateway.supportedOperators.map(value => String(value).trim().toLowerCase())
    : [];
  if (supportedOperators.length > 0 && !supportedOperators.includes(operatorSlug)) {
    return `${input.gateway.slug} n’est pas configuré pour l’opérateur ${operatorSlug.toUpperCase()}.`;
  }

  if (gatewaySlug === "feexpay" && !getFeexpayNetworkCode(countryCode, operatorSlug)) {
    return `FeexPay ne prend pas en charge ${operatorSlug.toUpperCase()} au ${countryCode}.`;
  }
  if (
    gatewaySlug === "banffpay" &&
    !isSupportedBanffPayCollectionRoute(countryCode, operatorSlug)
  ) {
    return `BanffPay ne documente pas de dépôt pour ${operatorSlug.toUpperCase()} au ${countryCode}.`;
  }
  return null;
}

export function validateGatewayRouteAssignment(input: {
  countryCode: string;
  operatorSlug: string;
  transactionType: string;
  gatewayIds: Array<string | null | undefined>;
  gateways: RouteGatewayOption[];
}): string | null {
  const ids = input.gatewayIds.map(id => id || null);
  const configuredIds = ids.filter((id): id is string => id !== null);
  if (new Set(configuredIds).size !== configuredIds.length) {
    return "Une passerelle ne peut apparaître qu’une seule fois dans la route.";
  }

  const gatewayMap = new Map(input.gateways.map(gateway => [gateway.id, gateway]));
  for (const [index, id] of ids.entries()) {
    if (!id) continue;
    const gateway = gatewayMap.get(id);
    if (!gateway) return "Une passerelle sélectionnée est introuvable.";
    if (index === 0 && !gateway.active) {
      return "La passerelle principale doit être active.";
    }
    const compatibilityError = getGatewayRouteCompatibilityError({
      countryCode: input.countryCode,
      operatorSlug: input.operatorSlug,
      transactionType: input.transactionType,
      gateway,
    });
    if (compatibilityError) return compatibilityError;
  }
  return null;
}
