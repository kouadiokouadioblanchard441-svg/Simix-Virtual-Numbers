import assert from "node:assert/strict";
import test from "node:test";
import { emailCampaignProgressStatus } from "../src/lib/email-campaign-progress";

test("monthly campaign remains pending while any recipients await delivery", () => {
  assert.equal(emailCampaignProgressStatus({ pending: 1, failed: 4 }), "pending");
});

test("monthly campaign reports delivery failures instead of claiming full success", () => {
  assert.equal(emailCampaignProgressStatus({ pending: 0, failed: 2 }), "failed");
  assert.equal(emailCampaignProgressStatus({ pending: 0, failed: 0 }), "sent");
});
