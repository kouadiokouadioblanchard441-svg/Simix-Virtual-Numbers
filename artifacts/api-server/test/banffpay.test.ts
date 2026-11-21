import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { fxProfitsTable, transactionsTable, usersTable } from "@workspace/db";
import { BanffPayClient, type BanffPayCredentials } from "../src/lib/banffpay";
import {
  formatBanffPayMsisdn,
  isValidBanffPayLocalAmount,
  resolveBanffPayCollectionConfig,
} from "../src/lib/banffpay-collection";
import {
  banffPayStatusMatches,
  failVerifiedBanffPayDeposit,
  makeBanffPayDepositId,
  parseBanffPayMeta,
  serializeBanffPayMeta,
  settleVerifiedBanffPayDeposit,
  type BanffPayDepositMeta,
} from "../src/lib/banffpay-settlement";
import type { BanffPayTransactionStatus } from "../src/lib/banffpay";

const originalFetch = globalThis.fetch;
const previousCiOrange = process.env.BANFFPAY_PROVIDER_CODE_CI_ORANGE;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousCiOrange === undefined) delete process.env.BANFFPAY_PROVIDER_CODE_CI_ORANGE;
  else process.env.BANFFPAY_PROVIDER_CODE_CI_ORANGE = previousCiOrange;
});

const credentials = (clientId: string): BanffPayCredentials => ({
  baseUrl: "https://staging-collections-api-gateway.banffapi.com",
  clientId,
  walletId: "wallet-test",
  banffId: "merchant-test",
  banffSecret: "secret-test-only",
});

test("BanffPay authenticates once and uses documented collection and status routes", async () => {
  let loginCount = 0;
  let chargeCount = 0;
  let statusCount = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/auth/login") {
      loginCount += 1;
      assert.equal(new Headers(init?.headers).get("X-ClientId"), "client-test-1");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        banff_id: "merchant-test",
        banff_secret: "secret-test-only",
      });
      return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 300000 }), { status: 200 });
    }
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-access-token");
    if (url.pathname === "/api/manager/v1/charge") {
      chargeCount += 1;
      assert.equal(init?.method, "POST");
      assert.equal(new Headers(init?.headers).get("Banff-wallet-id"), "wallet-test");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.merchantTransactionID, "merchant-tx-1");
      assert.equal(body.paymentCode, "110");
      assert.equal(body.amount, "1000");
      assert.equal(body.requestType, "Async");
      return new Response(JSON.stringify({
        responseStatus: { responseStatusCode: 201 },
        results: [{ statusCode: "01", merchantTransactionID: "merchant-tx-1" }],
      }), { status: 201 });
    }
    if (url.pathname === "/v1/api/report/transactionId/merchant-tx-1") {
      statusCount += 1;
      assert.equal(init?.method, "GET");
      assert.equal(new Headers(init?.headers).get("Banff-wallet-id"), null);
      return new Response(JSON.stringify({
        statusCode: "00",
        statusDescription: "SUCCESS",
        paymentReference: "provider-reference-1",
        merchantTransactionId: "merchant-tx-1",
        transactionDate: "2025-07-08T06:20:15.849143",
        remarks: "payment.completed",
      }), { status: 200 });
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  };

  const client = new BanffPayClient(credentials("client-test-1"));
  await client.checkCredentials();
  const initiated = await client.initiateCharge({
    merchantTransactionID: "merchant-tx-1",
    requestOrigin: "Simix",
    msisdn: "22997000000",
    countryCode: "BJ",
    currencyCode: "XOF",
    paymentCode: "110",
    amount: "1000",
    requestType: "Async",
    description: "Recharge Simix",
  });
  const status = await client.getTransactionStatus("merchant-tx-1");
  assert.equal(loginCount, 1);
  assert.equal(chargeCount, 1);
  assert.equal(statusCount, 1);
  assert.equal(initiated.results?.[0]?.statusCode, "01");
  assert.equal(status.statusCode, "00");
});

test("BanffPay authentication failures do not expose provider response bodies", async () => {
  globalThis.fetch = async () => new Response("sensitive provider diagnostic", { status: 401 });
  const client = new BanffPayClient(credentials("client-test-2"));
  await assert.rejects(client.checkCredentials(), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /sensitive provider diagnostic|secret-test-only/);
    return true;
  });
});

test("collection mapping is country/operator-specific and fails closed for missing provider IDs", () => {
  assert.equal(resolveBanffPayCollectionConfig("BJ", "mtn").paymentCode, "110");
  assert.equal(resolveBanffPayCollectionConfig("TG", "moov-money").paymentCode, "140");
  assert.equal(resolveBanffPayCollectionConfig("SN", "wave").paymentProvider, "wave-senegal");

  delete process.env.BANFFPAY_PROVIDER_CODE_CI_ORANGE;
  assert.throws(
    () => resolveBanffPayCollectionConfig("CI", "orange"),
    /BANFFPAY_PROVIDER_CODE_CI_ORANGE/,
  );
  process.env.BANFFPAY_PROVIDER_CODE_CI_ORANGE = "banff-orange-ci";
  const ci = resolveBanffPayCollectionConfig("CI", "orange");
  assert.equal(ci.paymentCode, "204");
  assert.equal(ci.paymentProvider, "banff-orange-ci");
  assert.deepEqual(ci.extraData, { provider: "banff-orange-ci" });
  assert.throws(() => resolveBanffPayCollectionConfig("NG", "bank"), /does not document|ne documente/i);
});

test("MSISDN formatting and local-currency amount validation reject malformed requests", () => {
  assert.equal(formatBanffPayMsisdn("0700000000", "+225"), "225700000000");
  assert.equal(formatBanffPayMsisdn("+225 07 00 00 00 00", "+225"), "225700000000");
  assert.equal(isValidBanffPayLocalAmount(1000), true);
  assert.equal(isValidBanffPayLocalAmount(0), false);
  assert.equal(isValidBanffPayLocalAmount(10.5), false);
});

const meta: BanffPayDepositMeta = {
  gatewayConfigId: "gateway-banffpay",
  merchantTransactionId: "merchant-tx-2",
  countryCode: "BJ",
  currencyCode: "XOF",
  amountLocal: 1000,
  paymentCode: "110",
};

function successStatus(overrides: Partial<BanffPayTransactionStatus> = {}): BanffPayTransactionStatus {
  return {
    statusCode: "00",
    statusDescription: "SUCCESS",
    paymentReference: "provider-reference-test",
    merchantTransactionId: "merchant-tx-2",
    transactionDate: "2025-07-08T06:20:15.849143",
    remarks: "payment.completed",
    ...overrides,
  };
}

test("settlement accepts BanffPay's documented status fields only for the exact stored reference", () => {
  const deposit = {
    externalDepositId: makeBanffPayDepositId(meta.merchantTransactionId),
    amount: 1000,
    gatewayMeta: serializeBanffPayMeta(meta),
  };
  assert.equal(parseBanffPayMeta(deposit.gatewayMeta)?.merchantTransactionId, meta.merchantTransactionId);
  assert.equal(banffPayStatusMatches(deposit, successStatus(), meta), true);
  assert.equal(banffPayStatusMatches(deposit, successStatus({ merchantTransactionId: "other" }), meta), false);
  assert.equal(banffPayStatusMatches(deposit, successStatus({ statusCode: "01" }), meta), false);
  assert.equal(banffPayStatusMatches({ ...deposit, amount: 0 }, successStatus(), meta), false);
  assert.equal(banffPayStatusMatches({ ...deposit, externalDepositId: "banffpay:other" }, successStatus(), meta), false);
});

function fakeDatabase(deposit: Record<string, any>, fx: Record<string, any> | null = null) {
  const effects = { credits: 0, fxStatuses: [] as string[] };
  const tx = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: () => ({
            limit: async () => table === transactionsTable && deposit.status === "pending" ? [deposit] : [],
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, any>) => {
        const builder: any = {
          returning: async () => {
            if (table !== transactionsTable || !["completed", "failed"].includes(values.status) || deposit.status !== "pending") return [];
            deposit.status = values.status;
            return [{ id: deposit.id }];
          },
          then: async (resolve: (value: unknown) => unknown) => {
            if (table === usersTable) effects.credits += 1;
            if (table === fxProfitsTable && values.status) {
              effects.fxStatuses.push(values.status);
              if (fx) fx.status = values.status;
            }
            return resolve(undefined);
          },
        };
        builder.where = () => builder;
        return builder;
      },
    }),
  };
  return {
    effects,
    database: { transaction: (callback: (tx: unknown) => Promise<unknown>) => callback(tx) },
  };
}

test("verified BanffPay completion credits stored wallet amount once; mismatch never credits", async () => {
  const deposit = {
    id: "tx-banff-1",
    userId: "user-1",
    type: "recharge",
    amount: 4500,
    status: "pending",
    externalDepositId: makeBanffPayDepositId(meta.merchantTransactionId),
    gatewayMeta: serializeBanffPayMeta(meta),
    createdAt: new Date(0),
  };
  const fx = { currency: "XOF", localAmount: "1000", status: "pending" };
  const fake = fakeDatabase(deposit, fx);
  const wrong = await settleVerifiedBanffPayDeposit(
    deposit.externalDepositId,
    successStatus({ merchantTransactionId: "different-reference" }),
    fake.database as never,
  );
  assert.equal(wrong.settled, false);
  assert.equal(deposit.status, "pending");
  assert.equal(fake.effects.credits, 0);

  const first = await settleVerifiedBanffPayDeposit(deposit.externalDepositId, successStatus(), fake.database as never);
  const duplicate = await settleVerifiedBanffPayDeposit(deposit.externalDepositId, successStatus(), fake.database as never);
  assert.equal(first.settled, true);
  assert.equal(first.amount, 4500);
  assert.equal(duplicate.settled, false);
  assert.equal(deposit.status, "completed");
  assert.equal(fake.effects.credits, 1);
  assert.deepEqual(fake.effects.fxStatuses, ["completed"]);
});

test("verified BanffPay failure marks deposit failed without crediting wallet", async () => {
  const deposit = {
    id: "tx-banff-failed",
    userId: "user-1",
    type: "recharge",
    amount: 4500,
    status: "pending",
    externalDepositId: makeBanffPayDepositId(meta.merchantTransactionId),
    gatewayMeta: serializeBanffPayMeta(meta),
    createdAt: new Date(0),
  };
  const fx = { currency: "XOF", localAmount: "1000", status: "pending" };
  const fake = fakeDatabase(deposit, fx);
  const failed = await failVerifiedBanffPayDeposit(
    deposit.externalDepositId,
    successStatus({ statusCode: "99" }),
    fake.database as never,
  );
  assert.equal(failed, true);
  assert.equal(deposit.status, "failed");
  assert.equal(fx.status, "failed");
  assert.equal(fake.effects.credits, 0);
});
