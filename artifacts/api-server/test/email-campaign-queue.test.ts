import assert from "node:assert/strict";
import test from "node:test";
import { buildCampaignQueueItems } from "../src/lib/email-campaign-queue";

test("campaign recipients are durably queued with stable keys before dispatch", () => {
  const scheduledAt = new Date("2026-12-19T12:00:00.000Z");
  const queueItems = buildCampaignQueueItems({
    campaignId: "campaign-123",
    recipients: [
      { id: "user-1", email: "one@example.org" },
      { id: null, email: "two@example.org" },
    ],
    from: "Simix <noreply@example.org>",
    subject: "Campaign",
    html: "<p>Hello</p>",
    text: "Hello",
    scheduledAt,
  });

  assert.equal(queueItems.length, 2);
  assert.deepEqual(queueItems.map(item => item.idempotencyKey), [
    "campaign-campaign-123-user-1",
    "campaign-campaign-123-two@example.org",
  ]);
  assert.ok(queueItems.every(item =>
    item.status === "pending" &&
    item.retryable === false &&
    item.attempts === 0 &&
    item.nextRetryAt === scheduledAt &&
    item.metadata.type === "admin_campaign" &&
    item.metadata.campaignId === "campaign-123",
  ));
});
