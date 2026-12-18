import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  clearPendingDeposit,
  loadPendingDeposit,
  mergeDirectActions,
  PENDING_KEY,
  savePendingDeposit,
  toDirectAction,
} from "./clapay-direct";

const link = "https://pay.wave.com/test-only-payment";

test("Wave action accepts canonical operator link and provider snake-case link", () => {
  for (const payload of [{ operatorPaymentUrl: link }, { payment_url_operator: link }]) {
    assert.equal(toDirectAction(payload).operatorPaymentUrl, link);
  }
});

test("alternative payment_url is an operator link only for the API payment mode", () => {
  assert.equal(toDirectAction({ paymentMode: "API", payment_url: link }).operatorPaymentUrl, link);
  for (const payload of [{ payment_url: link }, { paymentMode: "CHECKOUTPAGE", payment_url: link }]) {
    assert.equal(toDirectAction(payload).operatorPaymentUrl, null);
  }
});

test("unsafe and missing Wave links never become clickable actions", () => {
  for (const unsafe of ["javascript:alert(1)", "http://pay.wave.com/test", "//pay.wave.com/test", "https://user:pass@pay.wave.com/test", "invalid"]) {
    assert.equal(toDirectAction({ operatorPaymentUrl: unsafe, paymentMode: "API", payment_url: unsafe }).operatorPaymentUrl, null);
  }
  assert.equal(toDirectAction(null).operatorPaymentUrl, null);
  assert.equal(toDirectAction(undefined).operatorPaymentUrl, null);
});

test("operator completion link takes priority and MyNita code remains unchanged", () => {
  const result = toDirectAction({
    operatorPaymentUrl: link, paymentMode: "API", payment_url: "https://example.invalid/alternate",
    paymentOtp: "ACHAT001234", message: "En attente",
  });
  assert.equal(result.operatorPaymentUrl, link);
  assert.equal(result.paymentOtp, "ACHAT001234");
  assert.equal(result.message, "En attente");
});

test("Nigeria bank transfer details are parsed only while the temporary account is valid", () => {
  const transfer = {
    amountExpected: 5000,
    accountName: "FEE-CHKOUT",
    accountNumber: "1494901612",
    bankName: "Wema Bank",
    bankCode: "035",
    expiresAt: "2099-11-20T17:43:59.845Z",
  };
  assert.deepEqual(toDirectAction({ bankTransfer: transfer }).bankTransfer, transfer);
  assert.equal(toDirectAction({
    bankTransfer: { ...transfer, accountNumber: "123<script>" },
  }).bankTransfer, null);
  assert.equal(toDirectAction({
    bankTransfer: { ...transfer, expiresAt: "2020-01-01T00:00:00.000Z" },
  }).bankTransfer, null);
  const expired = toDirectAction({
    bankTransfer: { ...transfer, expiresAt: "2020-01-01T00:00:00.000Z" },
    message: "Compte : 1494901612",
  });
  assert.equal(expired.message?.includes("1494901612"), false);
  assert.equal(mergeDirectActions(
    { operatorPaymentUrl: null, paymentOtp: null, message: null, bankTransfer: transfer },
    { operatorPaymentUrl: null, paymentOtp: null, message: "Les coordonnées temporaires ont expiré.", bankTransfer: null },
    Date.parse("2099-11-20T17:44:00.000Z"),
  ).bankTransfer, null);
});

test("pending payment credentials are never persisted to session storage", () => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  savePendingDeposit({
    depositId: "deposit-test",
    message: null,
    methodSlug: "test",
    methodName: "Test",
    methodColor: "#000000",
    localAmount: 500,
    currencyCode: "XOF",
  });

  assert.equal(values.get(PENDING_KEY)?.includes("SENSITIVE-OTP"), false);
  assert.equal(loadPendingDeposit()?.depositId, "deposit-test");

  savePendingDeposit({
    depositId: "bank-deposit-test",
    message: "Banque : Wema Bank\nCompte : 1494901612",
    methodSlug: "bank_transfer_ng",
    methodName: "Virement bancaire",
    methodColor: "#000000",
    localAmount: 5000,
    currencyCode: "NGN",
  });
  assert.equal(values.get(PENDING_KEY)?.includes("1494901612"), false);
  assert.equal(loadPendingDeposit()?.message, null);

  // Remove credentials already stored by an older app version.
  values.set(PENDING_KEY, JSON.stringify({
    depositId: "deposit-test",
    paymentUrl: null,
    operatorPaymentUrl: link,
    paymentOtp: "OLD-SENSITIVE-OTP",
    message: null,
    methodSlug: "test",
    methodName: "Test",
    methodColor: "#000000",
    localAmount: 500,
    currencyCode: "XOF",
  }));
  assert.equal("paymentOtp" in (loadPendingDeposit() ?? {}), false);
  assert.equal(values.get(PENDING_KEY)?.includes("OLD-SENSITIVE-OTP"), false);
  assert.equal(values.get(PENDING_KEY)?.includes(link), false);

  clearPendingDeposit();
  assert.equal(values.has(PENDING_KEY), false);
  delete (globalThis as typeof globalThis & { sessionStorage?: unknown }).sessionStorage;
});