import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the admin button persists both activation and deactivation immediately", async () => {
  const page = await readFile(new URL("../../simix/src/pages/admin/emails.tsx", import.meta.url), "utf8");
  assert.match(page, /aria-pressed=\{form\.enabled\}/);
  assert.match(page, /onClick=\{toggleAgent\}/);
  assert.match(page, /saveConfig\(nextConfig, nextConfig\.enabled\)/);
  assert.match(page, /disabled=\{saveMutation\.isPending \|\| \(!form\.enabled && !canEnable\)\}/);
  assert.match(page, /form\.enabled \? "Désactiver Amoin" : "Activer Amoin"/);
  assert.doesNotMatch(page, /checked=\{form\.enabled\}/);
});

test("the backend authorizes the admin route and persists the activation flag", async () => {
  const route = await readFile(new URL("../src/routes/amoin.ts", import.meta.url), "utf8");
  assert.match(route, /adminRouter\.use\("\/admin", requireAdminJwt\)/);
  assert.match(route, /adminRouter\.put\("\/admin\/amoin", requireAdmin/);
  assert.match(route, /\[AMOIN_SETTING_KEYS\.enabled, String\(config\.enabled\)/);
  assert.match(route, /await db\.transaction\(async tx =>/);
  assert.doesNotMatch(route, /monthlyCampaignsEnabled && !config\.enabled/);
});

test("the worker and its queued payment retries honor the persisted switches", async () => {
  const worker = await readFile(new URL("../src/lib/amoin-agent.ts", import.meta.url), "utf8");
  const emailManager = await readFile(new URL("../src/lib/email-router/manager.ts", import.meta.url), "utf8");
  assert.match(worker, /if \(!shouldRunAmoinCycle\(config\.enabled\)\) return/);
  assert.match(worker, /async function isAmoinEnabled\(\): Promise<boolean>/);
  assert.match(worker, /if \(!await isAmoinEnabled\(\)\) return;/);
  assert.match(worker, /source: "amoin",\s*type: "amoin_payment_followup"/);
  assert.match(emailManager, /shouldRetryAmoinPaymentFollowup\(/);
  assert.match(emailManager, /metadata\}->>'source' IS DISTINCT FROM 'amoin'/);
  assert.match(emailManager, /metadata\}->>'type' = 'amoin_payment_followup'/);
});

test("monthly delivery synchronizes late signups, enforces per-month uniqueness, and keeps the quota global", async () => {
  const worker = await readFile(new URL("../src/lib/amoin-agent.ts", import.meta.url), "utf8");
  const emailManager = await readFile(new URL("../src/lib/email-router/manager.ts", import.meta.url), "utf8");
  assert.match(worker, /async function syncRecentMonthlyCampaignRecipients\(\)/);
  assert.match(worker, /async function syncMonthlyCampaignRecipients\(/);
  assert.match(worker, /missingAmoinRecipientIds\(recipients, existingUserIds\)/);
  assert.match(worker, /lt\(usersTable\.createdAt, nextMonth\)/);
  assert.match(worker, /sent_monthly_log\.sent_at >= \$\{monthStart\}/);
  assert.match(worker, /metadata: \{ type: "admin_campaign", campaignId: campaign\.id, source: "amoin", userId \}/);
  assert.match(worker, /metadata\}->>'type' = 'admin_campaign'/);
  assert.match(emailManager, /totalRecipients: total/);
  assert.match(emailManager, /emailCampaignProgressStatus\(\{ pending, failed \}\)/);
});

test("monthly campaign themes are selected and written by Amoin without an admin topic", async () => {
  const worker = await readFile(new URL("../src/lib/amoin-agent.ts", import.meta.url), "utf8");
  const route = await readFile(new URL("../src/routes/amoin.ts", import.meta.url), "utf8");
  const page = await readFile(new URL("../../simix/src/pages/admin/emails.tsx", import.meta.url), "utf8");

  assert.match(worker, /generateDraft\("monthly_campaign", \{\s*month:/);
  assert.doesNotMatch(worker, /monthlyTopic/);
  assert.doesNotMatch(route, /monthlyTopic/);
  assert.doesNotMatch(page, /monthlyTopic|Thème que Groq doit développer/);
  assert.match(worker, /async function getAmoinCampaignCatalogExamples/);
  assert.match(worker, /s\.sort_order <= 180/);
  assert.match(worker, /c\.numbers_enabled = TRUE/);
  assert.match(worker, /sca\.available > 0/);
  assert.match(worker, /COALESCE\(sp\.price, s\.price, c\.price\)/);
  assert.match(worker, /appendAmoinCatalogExamples\(draft\.body, catalogExamples\)/);
});
