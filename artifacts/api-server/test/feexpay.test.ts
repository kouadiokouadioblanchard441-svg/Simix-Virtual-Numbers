import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fxProfitsTable, transactionsTable, usersTable } from "@workspace/db";
import {
  FeexpayApiError,
  FeexpayClient,
  feexpayRequiresOtpAfterInitiation,
  feexpayRequiresOtpBeforeInitiation,
  FEEXPAY_ENABLED_MARKET_CHANNELS,
  FEEXPAY_MARKET_CATALOG,
  FEEXPAY_NIGERIA_BANK_CHANNELS,
  FEEXPAY_CARD_CHANNELS,
  FEEXPAY_PI_SPI_COUNTRIES,
  FEEXPAY_PI_SPI_CHANNELS,
  getFeexpayOtpChallengeKind,
  getFeexpayNetworkCode,
  isFeexpayNigeriaBankTransferActive,
  isSupportedFeexpayCurrency,
  normalizeFeexpayNigeriaBankTransfer,
  normalizeFeexpayStatus,
  verifyFeexpayWebhookSignature,
} from "../src/lib/feexpay";
import {
  feexpayStatusMatches,
  normalizeFeexpayOutcome,
  makeFeexpayDepositId,
  parseFeexpayMeta,
  serializeFeexpayMeta,
  settleVerifiedFeexpayDeposit,
  type FeexpayDepositMeta,
} from "../src/lib/feexpay-settlement";

test("FeexPay direct network mapping exposes all documented Mobile Money channels", () => {
  assert.equal(getFeexpayNetworkCode("CI", "orange"), "orange_ci");
  assert.equal(getFeexpayNetworkCode("BJ", "mtn"), "mtn");
  assert.equal(getFeexpayNetworkCode("TG", "moov"), "moov_tg");
  assert.equal(getFeexpayNetworkCode("TG", "tmoney"), "togocom_tg");
  assert.equal(getFeexpayNetworkCode("TG", "mtn"), null);
  assert.equal(getFeexpayNetworkCode("TG", "flooz"), null);
  assert.equal(getFeexpayNetworkCode("BJ", "coris"), "coris");
  assert.equal(getFeexpayNetworkCode("BJ", "bmo"), "bmo");
  assert.equal(getFeexpayNetworkCode("BF", "orange"), "orange_bf");
  assert.equal(getFeexpayNetworkCode("NG", "bank_transfer_ng"), "bank_transfer_ng");
  assert.equal(getFeexpayNetworkCode("NG", "pay_with_bank_ng"), "pay_with_bank_ng");
  assert.equal(getFeexpayNetworkCode("CI", "feexpay_card"), "card");
  assert.equal(getFeexpayNetworkCode("BJ", "feexpay_pi_spi"), "pi_spi");
  assert.equal(getFeexpayNetworkCode("GH", "mtn"), null);
});

test("FeexPay catalog enables all documented Mobile Money channels and identifies each OTP flow", () => {
  assert.deepEqual(
    [...new Set(FEEXPAY_MARKET_CATALOG.map(channel => channel.countryCode))].sort(),
    ["BF", "BJ", "CG", "CI", "SN", "TG"],
  );
  assert.equal(FEEXPAY_MARKET_CATALOG.length, 19);
  assert.equal(FEEXPAY_ENABLED_MARKET_CHANNELS.length, 19);
  assert.deepEqual(
    FEEXPAY_MARKET_CATALOG.filter(channel => channel.requiresCustomerOtp).map(channel => `${channel.countryCode}:${channel.operatorSlug}`).sort(),
    ["BF:orange", "BJ:bmo", "BJ:coris"],
  );
  assert.deepEqual(
    FEEXPAY_ENABLED_MARKET_CHANNELS.map(channel => `${channel.countryCode}:${channel.operatorSlug}`).sort(),
    FEEXPAY_MARKET_CATALOG.map(channel => `${channel.countryCode}:${channel.operatorSlug}`).sort(),
  );
  assert.equal(getFeexpayOtpChallengeKind("coris"), "coris");
  assert.equal(getFeexpayOtpChallengeKind("bmo"), "bmo");
  assert.equal(getFeexpayOtpChallengeKind("orange_bf"), null);
  assert.equal(feexpayRequiresOtpBeforeInitiation("orange_bf"), true);
  assert.equal(feexpayRequiresOtpAfterInitiation("orange_bf"), false);
  assert.equal(feexpayRequiresOtpAfterInitiation("coris"), true);
  assert.equal(feexpayRequiresOtpAfterInitiation("bmo"), true);
});

test("FeexPay catalog adds Nigeria bank rails and card checkout without inventing Ghana Payin routes", () => {
  assert.deepEqual(FEEXPAY_NIGERIA_BANK_CHANNELS.map(channel => channel.networkCode), [
    "bank_transfer_ng",
    "pay_with_bank_ng",
  ]);
  assert.equal(FEEXPAY_CARD_CHANNELS.length, 5);
  assert.deepEqual(FEEXPAY_PI_SPI_COUNTRIES, ["BJ", "BF", "CI", "GW", "ML", "NE", "SN", "TG"]);
  assert.equal(FEEXPAY_PI_SPI_CHANNELS.length, 8);
  assert.equal(FEEXPAY_ENABLED_MARKET_CHANNELS.length, 19);
  assert.equal(getFeexpayNetworkCode("GH", "mtn"), null);
});

test("FeexPay accepts documented XOF, XAF and NGN currencies", () => {
  assert.equal(isSupportedFeexpayCurrency("XOF"), true);
  assert.equal(isSupportedFeexpayCurrency("xaf"), true);
  assert.equal(isSupportedFeexpayCurrency("NGN"), true);
});

test("Nigeria bank Payins and card checkout use their documented direct endpoints", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; headers: Headers; body: Record<string, unknown> | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({
      url,
      method: String(init?.method),
      headers: new Headers(init?.headers),
      body,
    });
    const response = url.endsWith("/pay_with_bank_ng/banks")
      ? { banks: [{ code: "100004", name: "Opay" }, { code: "", name: "" }] }
      : url.endsWith("/requesttopay/pi_spi")
        ? { success: true, data: { reference: `ref-${calls.length}`, status: "PENDING", amount: 500, currency: "XOF" } }
      : { reference: `ref-${calls.length}`, status: "PENDING", amount: 5000, payment_url: "https://checkout.korapay.com/pay" };
    return new Response(JSON.stringify(response), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const client = new FeexpayClient("test_key_example", "shop-123");
    assert.deepEqual(await client.listNigeriaPayWithBanks(), [{ code: "100004", name: "Opay" }]);
    await client.initiateNigeriaBankTransfer({
      amount: 5000,
      email: "ada@example.com",
      description: "Recharge Simix",
      callbackInfo: { simix_deposit_id: "feexpay:bank-1" },
      idempotencyKey: "bank-1",
    });
    await client.initiateNigeriaPayWithBank({
      amount: 5000,
      bankCode: "100004",
      description: "Recharge Simix",
      callbackInfo: { simix_deposit_id: "feexpay:bank-2" },
      idempotencyKey: "bank-2",
    });
    await client.initiateCardPayin({
      amount: 1000,
      currency: "XOF",
      firstName: "Awa",
      lastName: "Kone",
      email: "awa@example.com",
      phoneNumber: "+229 97 00 00 00",
      city: "Cotonou",
      zip: "00229",
      countryCode: "BJ",
      description: "Recharge Simix",
      callbackInfo: "card-deposit-1",
    });
    const piSpi = await client.initiatePiSpiPayin({
      amount: 500,
      phoneNumber: 2250707000000,
      firstName: "Awa",
      lastName: "Kone",
      callbackUrl: "https://simix.site/api/wallet/feexpay/webhook",
      callbackInfo: "pi-spi-deposit-1",
    });
    assert.equal(piSpi.reference, "ref-5");

    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].url, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/pay_with_bank_ng/banks");
    assert.equal(calls[1].url, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/bank_transfer_ng");
    assert.equal(calls[1].body?.shop, "shop-123");
    assert.equal(calls[1].body?.amount, 5000);
    assert.equal(calls[1].body?.phoneNumber, undefined);
    assert.equal(calls[2].url, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/pay_with_bank_ng");
    assert.equal(calls[2].body?.bank_code, "100004");
    assert.equal(calls[3].url, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/init");
    assert.equal(calls[3].body?.amount, "1000");
    assert.equal(calls[3].body?.country, "BJ");
    assert.equal(calls[3].body?.phoneNumber, "22997000000");
    assert.equal(calls[4].url, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/pi_spi");
    assert.equal(calls[4].body?.phoneNumber, 2250707000000);
    assert.equal(calls[4].body?.callback_info, "pi-spi-deposit-1");
    assert.equal(calls[4].body?.callback_url, "https://simix.site/api/wallet/feexpay/webhook");
    await assert.rejects(client.initiatePiSpiPayin({
      amount: 500,
      phoneNumber: 2250707000000,
      firstName: "Awa",
      lastName: "Kone",
      callbackUrl: "http://simix.site/api/wallet/feexpay/webhook",
      callbackInfo: "pi-spi-deposit-2",
    }), FeexpayApiError);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Nigeria bank transfer details require the exact amount and a valid, unexpired account", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const response = {
    reference: "bank-ref",
    status: "PENDING",
    amount_expected: 5000,
    bank_account: {
      account_name: "FEE-CHKOUT",
      account_number: "1494901612",
      bank_name: "Wema Bank",
      bank_code: "035",
      expires_at: "2026-12-01T13:00:00.000Z",
    },
  };
  const normalized = normalizeFeexpayNigeriaBankTransfer(response, 5000, now);
  assert.deepEqual(normalized, {
    status: "ready",
    bankTransfer: {
      amountExpected: 5000,
      accountName: "FEE-CHKOUT",
      accountNumber: "1494901612",
      bankName: "Wema Bank",
      bankCode: "035",
      expiresAt: "2026-12-01T13:00:00.000Z",
    },
  });
  if (normalized.status === "ready") {
    assert.equal(isFeexpayNigeriaBankTransferActive(normalized.bankTransfer, now), true);
    assert.equal(isFeexpayNigeriaBankTransferActive(normalized.bankTransfer, Date.parse("2026-12-01T13:00:00.000Z")), false);
  }

  assert.deepEqual(normalizeFeexpayNigeriaBankTransfer(response, 5100, now), { status: "amount_mismatch" });
  assert.deepEqual(normalizeFeexpayNigeriaBankTransfer({
    ...response,
    bank_account: { ...response.bank_account, expires_at: "2026-12-01T11:00:00.000Z" },
  }, 5000, now), { status: "expired" });
  assert.deepEqual(normalizeFeexpayNigeriaBankTransfer({
    ...response,
    bank_account: { ...response.bank_account, expires_at: "" },
  }, 5000, now), { status: "invalid_expiry" });
  assert.deepEqual(normalizeFeexpayNigeriaBankTransfer({
    ...response,
    bank_account: { ...response.bank_account, account_number: "123<script>" },
  }, 5000, now), { status: "missing_details" });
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

test("Orange Burkina sends the customer OTP and required motif", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({ reference: "orange-bf-ref", status: "PENDING" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    await new FeexpayClient("test_key_example", "shop-123").initiatePayin({
      network: "orange_bf",
      amount: 1500,
      phoneNumber: "22670000000",
      otp: "123456",
      motif: "Simix recharge",
      description: "Recharge Simix",
      callbackInfo: {},
      idempotencyKey: "orange-bf-test",
    });
    assert.equal(capturedUrl, "https://api-v2.feexpay.me/api/transactions/public/requesttopay/orange_bf");
    const body = JSON.parse(String(capturedInit?.body));
    assert.equal(body.otp, "123456");
    assert.equal(body.motif, "Simixrecharge");
    assert.equal(body.phoneNumber, "22670000000");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("B-MO confirmation and cancellation use FeexPay's dedicated endpoints", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: String(init?.method),
      body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null,
    });
    return new Response(JSON.stringify({ reference: "bmo-ref", status: "SUCCESSFUL" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const client = new FeexpayClient("test_key_example", "shop-123");
    await client.confirmBmo("bmo-ref", "123456");
    await client.cancelBmo("bmo-ref");
    assert.deepEqual(calls, [
      {
        url: "https://api-v2.feexpay.me/api/transactions/public/requesttopay/bmo/confirm",
        method: "POST",
        body: { reference: "bmo-ref", otp: "123456" },
      },
      {
        url: "https://api-v2.feexpay.me/api/transactions/public/requesttopay/bmo/cancel",
        method: "POST",
        body: { reference: "bmo-ref" },
      },
    ]);
    await assert.rejects(client.confirmBmo("bmo-ref", "secret"), FeexpayApiError);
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
    return new Response(JSON.stringify({ success: true, data: { reference: "ref-abc", status: "SUCCESSFUL", amount: 1000 } }), {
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

test("bank-transfer settlement validates reference and amount when no phone number exists", () => {
  const meta: FeexpayDepositMeta = {
    gatewayConfigId: "gateway-1",
    network: "bank_transfer_ng",
    countryCode: "NG",
    currencyCode: "NGN",
    amountLocal: 5000,
    phoneNumber: "",
    idempotencyKey: "bank-deposit-1",
    providerReference: "bank-ref-1",
  };
  assert.equal(normalizeFeexpayOutcome("feexpay:bank-deposit-1", meta, {
    reference: "bank-ref-1",
    status: "SUCCESSFUL",
    amount: 5000,
    currency: "NGN",
  }), "completed");
});

test("FeexPay OTP challenge metadata stores only the reference and expiry", () => {
  const meta: FeexpayDepositMeta = {
    gatewayConfigId: "gateway-1",
    network: "bmo",
    countryCode: "BJ",
    currencyCode: "XOF",
    amountLocal: 1000,
    phoneNumber: "2290160000000",
    idempotencyKey: "tracking-otp",
    providerReference: "bmo-ref",
    otpChallenge: {
      kind: "bmo",
      state: "awaiting_otp",
      expiresAt: "2026-12-18T15:00:00.000Z",
    },
  };
  const serialized = serializeFeexpayMeta({
    ...meta,
    otp: "123456",
    operatorOtp: "654321",
  } as FeexpayDepositMeta);
  assert.deepEqual(JSON.parse(serialized), meta);
  assert.deepEqual(parseFeexpayMeta(serialized), meta);
  assert.equal(serialized.includes("123456"), false);
  assert.equal(serialized.includes("654321"), false);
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
  assert.match(wallet, /router\.post\("\/wallet\/deposit\/:depositId\/feexpay\/confirm"/);
  assert.match(wallet, /client\.confirmBmo/);
  assert.match(wallet, /network === "bmo" \? localPhone : msisdn/);
  assert.match(wallet, /otpBeforeInitiation/);
  assert.match(wallet, /payment_url: null/);
});

test("Nigeria bank transfer instructions are expiry-checked and rendered without browser persistence", async () => {
  const wallet = await readFile(new URL("../src/routes/wallet.ts", import.meta.url), "utf8");
  const pendingOverlay = await readFile(new URL("../../simix/src/components/wallet-pending-overlay.tsx", import.meta.url), "utf8");
  const directHelpers = await readFile(new URL("../../simix/src/lib/clapay-direct.ts", import.meta.url), "utf8");
  assert.match(wallet, /normalizeFeexpayNigeriaBankTransfer/);
  assert.match(wallet, /bankTransfer: activeBankTransfer/);
  assert.match(wallet, /Les coordonnées temporaires ont expiré/);
  assert.match(pendingOverlay, /panel-feexpay-ng-bank-transfer/);
  assert.match(pendingOverlay, /button-copy-feexpay-ng-account/);
  assert.match(pendingOverlay, /text-feexpay-ng-account-expired/);
  assert.match(directHelpers, /methodSlug === "bank_transfer_ng" \? \{ \.\.\.data, message: null \}/);
  assert.match(directHelpers, /mergeDirectActions/);
});
