import assert from "node:assert/strict";
import test from "node:test";
import {
  campaignMonthKey,
  campaignRecipientIdempotencyKey,
  classifyPaymentFollowup,
  paymentFollowupIdempotencyKey,
  remainingCampaignDailyAllowance,
} from "../src/lib/amoin-policy";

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

test("Amoin identifiers are stable for retries and scoped to a recipient", () => {
  assert.equal(paymentFollowupIdempotencyKey("tx-123"), "amoin-deposit-tx-123");
  assert.equal(campaignRecipientIdempotencyKey("camp-1", "user-2"), "campaign-camp-1-user-2");
  assert.equal(campaignMonthKey(new Date("2026-12-19T23:00:00-05:00")), "2026-12");
});
