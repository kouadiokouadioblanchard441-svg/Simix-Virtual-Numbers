import assert from "node:assert/strict";
import test from "node:test";
import {
  appendAmoinCatalogExamples,
  campaignMonthKey,
  campaignRecipientIdempotencyKey,
  classifyPaymentFollowup,
  missingAmoinRecipientIds,
  paymentFollowupIdempotencyKey,
  requiredAmoinDailyCapacity,
  remainingCampaignDailyAllowance,
} from "../src/lib/amoin-policy";

test("campaign price examples stay tied to distinct catalog countries and format FCFA", () => {
  const result = appendAmoinCatalogExamples("Découvrez les numéros virtuels Simix.", [
    { serviceName: "WhatsApp", countryName: "Côte d’Ivoire", countryCode: "CI", price: 1500 },
    { serviceName: "Telegram", countryName: "Bénin", countryCode: "BJ", price: 900 },
    { serviceName: "Google", countryName: "Côte d’Ivoire", countryCode: "CI", price: 1200 },
    { serviceName: "Instagram", countryName: "Sénégal", countryCode: "SN", price: 1100 },
    { serviceName: "Facebook", countryName: "Burkina Faso", countryCode: "BF", price: 800 },
  ]);

  assert.match(result, /WhatsApp en Côte d’Ivoire : 1[\s\u202f]?500 FCFA/);
  assert.match(result, /Telegram en Bénin : 900 FCFA/);
  assert.match(result, /Instagram en Sénégal : 1[\s\u202f]?100 FCFA/);
  assert.doesNotMatch(result, /Google en Côte d’Ivoire/);
  assert.doesNotMatch(result, /Facebook en Burkina Faso/);
  assert.match(result, /prix et disponibilités peuvent évoluer/);
});

test("campaign copy stays usable when no active catalog prices are available", () => {
  assert.equal(appendAmoinCatalogExamples("  E-mail Simix.  ", []), "E-mail Simix.");
});

test("a pending deposit triggers only after the configured delay", () => {
  const now = new Date("2026-12-19T12:00:00.000Z");
  assert.equal(
    classifyPaymentFollowup("pending", new Date("2026-12-19T09:01:00.000Z"), now, 3),
    null,
  );
  assert.equal(
    classifyPaymentFollowup("pending", new Date("2026-12-19T09:00:00.000Z"), now, 3),
    "pending_over_3h",
  );
  assert.equal(
    classifyPaymentFollowup("completed", new Date("2026-12-19T08:00:00.000Z"), now, 3),
    null,
  );
});

test("a terminal failed deposit is eligible immediately", () => {
  assert.equal(
    classifyPaymentFollowup("failed", new Date("2026-12-19T11:59:00.000Z"), new Date("2026-12-19T12:00:00.000Z"), 3),
    "failed",
  );
});

test("monthly batches respect the configured daily recipient cap", () => {
  assert.equal(remainingCampaignDailyAllowance(10, 0), 10);
  assert.equal(remainingCampaignDailyAllowance(10, 7), 3);
  assert.equal(remainingCampaignDailyAllowance(10, 10), 0);
  assert.equal(remainingCampaignDailyAllowance(10, 12), 0);
});

test("monthly roster reconciliation selects only newly eligible user ids once", () => {
  const missing = missingAmoinRecipientIds(
    [{ id: "user-a" }, { id: "user-b" }, { id: "user-b" }, { id: "user-c" }],
    new Set(["user-a"]),
  );
  assert.deepEqual(missing, [{ id: "user-b" }, { id: "user-c" }]);
});

test("monthly capacity forecasts the daily rate needed to clear backlog", () => {
  assert.equal(requiredAmoinDailyCapacity({
    pendingBacklog: 20,
    untrackedCurrentRecipients: 10,
    daysRemaining: 10,
  }), 3);
  assert.equal(requiredAmoinDailyCapacity({
    pendingBacklog: 1,
    untrackedCurrentRecipients: 0,
    daysRemaining: 0,
  }), 1);
});

test("Amoin identifiers are stable for retries and scoped to a recipient", () => {
  assert.equal(paymentFollowupIdempotencyKey("tx-123"), "amoin-deposit-tx-123");
  assert.equal(campaignRecipientIdempotencyKey("camp-1", "user-2"), "campaign-camp-1-user-2");
  assert.equal(campaignMonthKey(new Date("2026-12-19T23:00:00-05:00")), "2026-12");
});
