import assert from "node:assert/strict";
import test from "node:test";
import {
  getGatewayRouteCompatibilityError,
  validateGatewayRouteAssignment,
  type RouteGatewayOption,
} from "../src/lib/payment-routing-compatibility";

const gateways: RouteGatewayOption[] = [
  {
    id: "clapay-id",
    slug: "clapay",
    type: "deposit",
    active: true,
    supportedCountries: ["CI", "SN"],
    supportedOperators: ["orange", "mtn"],
  },
  { id: "feexpay-id", slug: "feexpay", type: "deposit", active: true },
  { id: "banffpay-id", slug: "banffpay", type: "deposit", active: true },
  { id: "inactive-id", slug: "clapay", type: "deposit", active: false },
  { id: "unknown-id", slug: "custom-pay", type: "deposit", active: true },
];

test("FeexPay routes accept documented operator-country channels only", () => {
  assert.equal(getGatewayRouteCompatibilityError({
    countryCode: "CI",
    operatorSlug: "orange",
    transactionType: "deposit",
    gateway: gateways[1],
  }), null);

  assert.match(getGatewayRouteCompatibilityError({
    countryCode: "GH",
    operatorSlug: "mtn",
    transactionType: "deposit",
    gateway: gateways[1],
  }) ?? "", /ne prend pas en charge/i);

  assert.equal(getGatewayRouteCompatibilityError({
    countryCode: "NG",
    operatorSlug: "bank_transfer_ng",
    transactionType: "deposit",
    gateway: gateways[1],
  }), null);
});

test("BanffPay routes accept only documented collection channels", () => {
  assert.equal(getGatewayRouteCompatibilityError({
    countryCode: "BJ",
    operatorSlug: "mtn",
    transactionType: "deposit",
    gateway: gateways[2],
  }), null);
  assert.match(getGatewayRouteCompatibilityError({
    countryCode: "NG",
    operatorSlug: "bank_transfer_ng",
    transactionType: "deposit",
    gateway: gateways[2],
  }) ?? "", /ne documente pas/i);
});

test("route assignment rejects inactive primaries, duplicate gateways and unknown integrations", () => {
  assert.match(validateGatewayRouteAssignment({
    countryCode: "CI",
    operatorSlug: "orange",
    transactionType: "deposit",
    gatewayIds: ["inactive-id"],
    gateways,
  }) ?? "", /doit être active/i);

  assert.match(validateGatewayRouteAssignment({
    countryCode: "CI",
    operatorSlug: "orange",
    transactionType: "deposit",
    gatewayIds: ["clapay-id", "clapay-id"],
    gateways,
  }) ?? "", /qu’une seule fois/i);

  assert.match(validateGatewayRouteAssignment({
    countryCode: "CI",
    operatorSlug: "orange",
    transactionType: "deposit",
    gatewayIds: ["unknown-id"],
    gateways,
  }) ?? "", /n’a pas d’intégration/i);
});

test("withdrawals cannot be routed to deposit-only providers", () => {
  assert.match(getGatewayRouteCompatibilityError({
    countryCode: "CI",
    operatorSlug: "orange",
    transactionType: "withdrawal",
    gateway: gateways[1],
  }) ?? "", /que les dépôts/i);
});

test("gateway market metadata blocks country and operator combinations outside its configured scope", () => {
  assert.match(getGatewayRouteCompatibilityError({
    countryCode: "NG",
    operatorSlug: "orange",
    transactionType: "deposit",
    gateway: gateways[0],
  }) ?? "", /pas configuré pour le pays/i);

  assert.match(getGatewayRouteCompatibilityError({
    countryCode: "CI",
    operatorSlug: "wave",
    transactionType: "deposit",
    gateway: gateways[0],
  }) ?? "", /pas configuré pour l’opérateur/i);
});
