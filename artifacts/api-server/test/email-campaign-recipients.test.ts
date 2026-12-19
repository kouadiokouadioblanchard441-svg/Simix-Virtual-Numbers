import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeCampaignRecipientEmail,
  resolveSelectedCampaignRecipients,
} from "../src/lib/email-campaign-recipients";

test("manual campaign selection resolves only the requested, eligible users", () => {
  const recipients = resolveSelectedCampaignRecipients(
    [
      { id: "selected", email: "  person@example.org  ", fullName: "Selected", status: "Actif" },
      { id: "other", email: "other@example.org", fullName: "Other", status: "Actif" },
      { id: "blocked", email: "blocked@example.org", fullName: "Blocked", status: "Bloqué" },
      { id: "placeholder", email: "user@simix.site", fullName: "Placeholder", status: "Actif" },
    ],
    ["selected", "blocked", "placeholder"],
  );

  assert.deepEqual(recipients, [
    { id: "selected", email: "person@example.org", fullName: "Selected" },
  ]);
});

test("campaign email normalization rejects malformed and placeholder addresses", () => {
  assert.equal(normalizeCampaignRecipientEmail("  person@example.org  "), "person@example.org");
  assert.equal(normalizeCampaignRecipientEmail("not-an-email"), null);
  assert.equal(normalizeCampaignRecipientEmail("person @example.org"), null);
  assert.equal(normalizeCampaignRecipientEmail("person@example.com"), null);
  assert.equal(normalizeCampaignRecipientEmail("person@test.com"), null);
});
