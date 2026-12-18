import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fxProfitsTable, transactionsTable, usersTable } from "@workspace/db";
import {
  FeexpayApiError,
  FeexpayClient,
  getFeexpayNetworkCode,
  normalizeFeexpayStatus,
  verifyFeexpayWebhookSignature,
} from "../src/lib/feexpay";
import {
  feexpayStatusMatches,
  normalizeFeexpayOutcome,
  makeFeexpayDepositId,
  serializeFeexpayMeta,
  settleVerifiedFeexpayDeposit,
  type FeexpayDepositMeta,
} from "../src/lib/feexpay-settlement";

test("FeexPay direct network mapping only exposes documented single-step channels", () => {
  assert.equal(getFeexpayNetworkCode("CI", "orange"), "orange_ci");
  assert.equal(getFeexpayNetworkCode("BJ", "mtn"), "mtn");
  assert.equal(getFeexpayNetworkCode("TG", "moov"), "moov_tg");
  assert.equal(getFeexpayNetworkCode("TG", "tmoney"), "togocom_tg");
  assert.equal(getFeexpayNetworkCode("GH", "mtn"), null);
  assert.equal(getFeexpayNetworkCode("BJ", "coris"), null);
  assert.equal(getFeexpayNetworkCode("BJ", "bmo"), null);
});

test("direct Payin sends the v2 network route, XOF amount and idempotency key", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({
      reference: "fp-ref-123",
      status: "PENDING",
      amount: 1000,
      phoneNumber: "22507000000",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    const client = new FeexpayClient("test_key_example", "shop-123");
    const result = await client.initiatePayin({
      network: "mtn_ci",
      amount: 1000,
      phoneNumber: "+225 07 00 00 00",
      firstName: "Awa",
      description: "Recharge Simix",
      callbackInfo: { simix_deposit_id: "feexpay:tracking-1" },
      idempotencyKey: "tracking-1",
    });

    assert.equal(result.reference, "fp-ref-123");
    assert.equal(capturedUrl, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/mtn_ci");
    assert.equal(new Headers(capturedInit?.headers).get("Authorization"), "Bearer test_key_example");
    assert.equal(new Headers(capturedInit?.headers).get("Idempotency-Key"), "tracking-1");
    const body = JSON.parse(String(capturedInit?.body));
    assert.equal(body.shop, "shop-123");
    assert.equal(body.amount, 1000);
    assert.equal(body.phoneNumber, "22507000000");
    assert.equal(body.first_name, "Awa");
    assert.deepEqual(body.callback_info, { simix_deposit_id: "feexpay:tracking-1" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status lookup uses FeexPay's authoritative Payin status endpoint", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedMethod = "";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedMethod = String(init?.method);
    return new Response(JSON.stringify({ reference: "ref-abc", status: "SUCCESSFUL", amount: 1000 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const result = await new FeexpayClient("test_key_example", "shop-123").getPaymentStatus("ref-abc");
    assert.equal(capturedUrl, "https://api-v2.feexpay.me/api/transactions/public/single/status/ref-abc");
    assert.equal(capturedMethod, "GET");
    assert.equal(result.status, "SUCCESSFUL");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FeexPay API failures expose a safe code and status, not the full provider response", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    code: "INVALID_SANDBOX_TEST_NUMBER",
    phoneNumber: "private-number",
    message: "private provider details",
  }), { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(
      new FeexpayClient("test_key_example", "shop-123").getPaymentStatus("ref-abc"),
      (error: unknown) => {
        assert.ok(error instanceof FeexpayApiError);
        assert.equal(error.statusCode, 400);
        assert.equal(error.message, "FeexPay request failed (INVALID_SANDBOX_TEST_NUMBER)");
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("webhook verification checks HMAC, delivery ID, raw body and freshness", () => {
  const rawBody = JSON.stringify({ reference: "ref-abc", status: "SUCCESSFUL" });
  const timestamp = "1760000000";
  const deliveryId = "delivery-1";
  const secret = "webhook-secret";
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${deliveryId}.${rawBody}`)
    .digest("hex");
  const input = {
    rawBody,
    timestamp,
    deliveryId,
    signature: `v1=${signature}`,
    secret,
    nowMs: Number(timestamp) * 1000,
  };

  assert.equal(verifyFeexpayWebhookSignature(input), true);
  assert.equal(verifyFeexpayWebhookSignature({ ...input, rawBody: `${rawBody} ` }), false);
  assert.equal(verifyFeexpayWebhookSignature({ ...input, deliveryId: "another-delivery" }), false);
  assert.equal(verifyFeexpayWebhookSignature({ ...input, nowMs: Number(timestamp) * 1000 + 301_000 }), false);
});

test("deposit settlement requires the stored provider reference and matching amount", () => {
  const externalDepositId = "feexpay:tracking-1";
  const meta: FeexpayDepositMeta = {
    gatewayConfigId: "gateway-1",
    network: "mtn_ci",
    countryCode: "CI",
    currencyCode: "XOF",
    amountLocal: 1000,
    phoneNumber: "22507000000",
    idempotencyKey: "tracking-1",
    providerReference: "fp-ref-123",
  };
  const verified = {
    reference: "fp-ref-123",
    status: "SUCCESSFUL",
    amount: 1000,
    phoneNumber: "+225 07 00 00 00",
  };

  assert.equal(feexpayStatusMatches(externalDepositId, meta, verified), true);
  assert.equal(normalizeFeexpayOutcome(externalDepositId, meta, verified), "completed");
  assert.equal(feexpayStatusMatches(externalDepositId, meta, { ...verified, amount: 2000 }), false);
  assert.equal(feexpayStatusMatches(externalDepositId, meta, { ...verified, reference: "other-ref" }), false);
  assert.equal(normalizeFeexpayStatus("PENDING"), "pending");
  assert.equal(normalizeFeexpayStatus("FAILED"), "failed");
});

function fakeSettlementDatabase(deposit: Record<string, unknown>, fx: Record<string, unknown>) {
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
      set: (values: Record<string, unknown>) => {
        const builder: any = {
          returning: async () => {
            if (table !== transactionsTable || !["completed", "failed"].includes(String(values.status)) || deposit.status !== "pending") return [];
            deposit.status = values.status;
            return [{ id: deposit.id }];
          },
          then: async (resolve: (value: unknown) => unknown) => {
            if (table === usersTable) effects.credits += 1;
            if (table === fxProfitsTable && values.status) {
              effects.fxStatuses.push(String(values.status));
              fx.status = values.status;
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
    database: { transaction: (callback: (transaction: unknown) => Promise<unknown>) => callback(tx) },
  };
}

test("verified FeexPay success credits the stored FCFA amount once; mismatches never credit", async () => {
  const meta: FeexpayDepositMeta = {
    gatewayConfigId: "gateway-feexpay",
    network: "mtn_ci",
    countryCode: "CI",
    currencyCode: "XOF",
    amountLocal: 1000,
    phoneNumber: "22507000000",
    idempotencyKey: "tracking-2",
    providerReference: "fp-ref-456",
  };
  const deposit = {
    id: "tx-feexpay-1",
    userId: "user-1",
    type: "recharge",
    amount: 4500,
    status: "pending",
    externalDepositId: makeFeexpayDepositId("tracking-2"),
    gatewayMeta: serializeFeexpayMeta(meta),
  };
  const fx = { status: "pending" };
  const fake = fakeSettlementDatabase(deposit, fx);
  const wrong = await settleVerifiedFeexpayDeposit(deposit.externalDepositId, {
    reference: "fp-ref-456",
    status: "SUCCESSFUL",
    amount: 1200,
  }, fake.database as never);
  assert.equal(wrong.settled, false);
  assert.equal(deposit.status, "pending");
  assert.equal(fake.effects.credits, 0);

  const verified = { reference: "fp-ref-456", status: "SUCCESSFUL", amount: 1000 };
  const first = await settleVerifiedFeexpayDeposit(deposit.externalDepositId, verified, fake.database as never);
  const duplicate = await settleVerifiedFeexpayDeposit(deposit.externalDepositId, verified, fake.database as never);
  assert.equal(first.settled, true);
  assert.equal(first.amount, 4500);
  assert.equal(duplicate.settled, false);
  assert.equal(deposit.status, "completed");
  assert.equal(fake.effects.credits, 1);
  assert.deepEqual(fake.effects.fxStatuses, ["completed"]);
});

test("verified FeexPay failure marks the deposit failed without crediting wallet", async () => {
  const meta: FeexpayDepositMeta = {
    gatewayConfigId: "gateway-feexpay",
    network: "orange_ci",
    countryCode: "CI",
    currencyCode: "XOF",
    amountLocal: 1000,
    phoneNumber: "22507000000",
    idempotencyKey: "tracking-3",
    providerReference: "fp-ref-789",
  };
  const deposit = {
    id: "tx-feexpay-failed",
    userId: "user-1",
    type: "recharge",
    amount: 1000,
    status: "pending",
    externalDepositId: makeFeexpayDepositId("tracking-3"),
    gatewayMeta: serializeFeexpayMeta(meta),
  };
  const fx = { status: "pending" };
  const fake = fakeSettlementDatabase(deposit, fx);
  const result = await settleVerifiedFeexpayDeposit(deposit.externalDepositId, {
    reference: "fp-ref-789",
    status: "FAILED",
    amount: 1000,
  }, fake.database as never);
  assert.equal(result.failed, true);
  assert.equal(deposit.status, "failed");
  assert.equal(fake.effects.credits, 0);
  assert.deepEqual(fake.effects.fxStatuses, ["failed"]);
});

test("wallet route captures signed webhook bodies and reconciles FeexPay status before crediting", async () => {
  const wallet = await readFile(new URL("../src/routes/wallet.ts", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
  assert.match(app, /"\/api\/wallet\/feexpay\/webhook"/);
  assert.match(wallet, /router\.post\("\/wallet\/feexpay\/webhook"/);
  assert.match(wallet, /verifyFeexpayWebhookSignature/);
  assert.match(wallet, /client\.getPaymentStatus\(reference\)/);
  assert.match(wallet, /settleVerifiedFeexpayDeposit\(depositId, verifiedStatus\)/);
  assert.match(wallet, /activeGateway === "feexpay"/);
  assert.match(wallet, /payment_url: null/);
});
