import assert from "node:assert/strict";
import test from "node:test";
import {
  canWaitIndefinitelyForQuota,
  getEmailRetryDecision,
  isQuotaOrRateLimitError,
} from "../src/lib/email-router/retry-policy";
import { ProviderSendError, type EmailPayload } from "../src/lib/email-router/types";

const campaignPayload: EmailPayload = {
  to: "recipient@example.org",
  subject: "Campaign",
  html: "<p>Campaign</p>",
  metadata: { type: "admin_campaign", campaignId: "campaign-id" },
};

test("quota detection recognizes structured HTTP 429 responses without quota wording", () => {
  assert.equal(
    isQuotaOrRateLimitError(new ProviderSendError("Provider temporarily unavailable", {
      kind: "temporary",
      status: 429,
    })),
    true,
  );
  assert.equal(isQuotaOrRateLimitError(new Error("Monthly quota exceeded")), true);
  assert.equal(isQuotaOrRateLimitError(new Error("Invalid recipient")), false);
});

test("campaign quota failures stay retryable after the normal attempt limit", () => {
  assert.equal(canWaitIndefinitelyForQuota(campaignPayload), true);
  assert.deepEqual(
    getEmailRetryDecision({
      payload: campaignPayload,
      quotaOrRateLimitDetected: true,
      definitiveFailureDetected: false,
      attempts: 12,
    }),
    { retryable: true, remainsPending: true, delayMs: 15 * 60_000 },
  );
});

test("authentication emails do not remain queued indefinitely for quota errors", () => {
  const otpPayload = { ...campaignPayload, metadata: { type: "otp" } };
  assert.equal(canWaitIndefinitelyForQuota(otpPayload), false);
  assert.deepEqual(
    getEmailRetryDecision({
      payload: otpPayload,
      quotaOrRateLimitDetected: true,
      definitiveFailureDetected: false,
      attempts: 5,
    }),
    { retryable: false, remainsPending: false, delayMs: 15 * 60_000 },
  );
});
