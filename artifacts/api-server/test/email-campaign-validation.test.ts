import assert from "node:assert/strict";
import test from "node:test";
import {
  escapeCampaignText,
  parseEmailCampaignRequest,
} from "../src/lib/email-campaign-validation";

const validUserId = "f2d19d89-1d1b-4cb6-bcd8-095cb28490a0";

test("campaign request accepts only server-supported campaign fields", () => {
  assert.deepEqual(
    parseEmailCampaignRequest({ subject: "  Info  ", body: "  Bonjour  " }),
    {
      ok: true,
      value: {
        subject: "Info",
        body: "Bonjour",
        templateType: "info",
        recipientsType: "all",
      },
    },
  );
  assert.equal(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      htmlContent: "<script>alert(1)</script>",
    }).ok,
    false,
  );
  assert.equal(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      recipients: ["attacker@example.org"],
    }).ok,
    false,
  );
});

test("manual campaign selection requires valid IDs and removes duplicates", () => {
  assert.deepEqual(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      recipientsType: "specific",
      userIds: [validUserId, validUserId],
    }),
    {
      ok: true,
      value: {
        subject: "Info",
        body: "Bonjour",
        templateType: "info",
        recipientsType: "specific",
        userIds: [validUserId],
      },
    },
  );
  assert.equal(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      recipientsType: "specific",
      userIds: ["not-a-uuid"],
    }).ok,
    false,
  );
  assert.equal(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      recipientsType: "all",
      userIds: [validUserId],
    }).ok,
    false,
  );
});

test("campaign request rejects invalid types and excessive content", () => {
  assert.equal(
    parseEmailCampaignRequest({ subject: 123, body: "Bonjour" }).ok,
    false,
  );
  assert.equal(
    parseEmailCampaignRequest({
      subject: "Info",
      body: "Bonjour",
      templateType: "unknown",
    }).ok,
    false,
  );
  assert.equal(
    parseEmailCampaignRequest({ subject: "x".repeat(201), body: "Bonjour" }).ok,
    false,
  );
  assert.equal(
    parseEmailCampaignRequest({ subject: "Info", body: "x".repeat(20_001) }).ok,
    false,
  );
});

test("campaign text is escaped before server-side HTML rendering", () => {
  assert.equal(
    escapeCampaignText(`<script>alert("x") & 'y'</script>`),
    "&lt;script&gt;alert(&quot;x&quot;) &amp; &#039;y&#039;&lt;/script&gt;",
  );
});
