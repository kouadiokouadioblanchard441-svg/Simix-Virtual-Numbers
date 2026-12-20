import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Amoin test is admin-only, sends to one explicit address, and stores safe diagnostic history", async () => {
  const route = await readFile(new URL("../src/routes/amoin.ts", import.meta.url), "utf8");
  const agent = await readFile(new URL("../src/lib/amoin-agent.ts", import.meta.url), "utf8");
  const api = await readFile(new URL("../../simix/src/lib/admin-api.ts", import.meta.url), "utf8");
  const page = await readFile(new URL("../../simix/src/pages/admin/emails.tsx", import.meta.url), "utf8");

  assert.match(route, /adminRouter\.use\("\/admin", requireAdminJwt\)/);
  assert.match(route, /adminRouter\.post\("\/admin\/amoin\/test", requireAdmin/);
  assert.match(route, /adminRouter\.get\("\/admin\/amoin\/test-runs", requireAdmin/);
  assert.match(route, /recipientEmail: z\.string\(\)\.trim\(\)\.email\(\)\.max\(254\)/);
  assert.match(route, /action: "amoin_test"/);
  assert.match(route, /safeAmoinTestError\(error\)/);
  assert.match(route, /emailSendLogsTable/);
  assert.match(route, /const queueStates = queueIds\.length > 0/);
  assert.match(route, /queuedStatus === "sent"/);

  assert.match(agent, /export async function runAmoinTestDelivery/);
  assert.match(agent, /to: recipientEmail/);
  assert.match(agent, /source: "amoin_test"/);
  assert.match(agent, /idempotencyKey: `amoin-test-\$\{testRunId\}`/);
  assert.match(agent, /const SAFE_GROQ_TEST_ERRORS = new Set/);
  assert.doesNotMatch(agent, /metadata: \{\s*source: "amoin_test",[\s\S]{0,150}userId:/);

  assert.match(api, /runAmoinTest: \(data: \{ recipientEmail: string \}\)/);
  assert.match(api, /getAmoinTestRuns: \(params\?/);
  assert.match(page, /function AmoinTestPanel\(\)/);
  assert.match(page, /adminApi\.runAmoinTest\(\{ recipientEmail: email \}\)/);
  assert.match(page, /adminApi\.getAmoinTestRuns\(\{ limit: 20 \}\)/);
  assert.match(page, /data-testid="button-run-amoin-test"/);
  assert.match(page, /data-testid="button-refresh-amoin-test-logs"/);
  assert.match(page, /amoinTestErrorLabel\(run\.errorCode\)/);
  assert.match(page, /sans activer Amoin ni contacter les clients/);
});
