import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Amoin follow-up history is admin-gated, tied to deposits, and fully paginated", async () => {
  const route = await readFile(new URL("../src/routes/amoin.ts", import.meta.url), "utf8");
  const api = await readFile(new URL("../../simix/src/lib/admin-api.ts", import.meta.url), "utf8");
  const page = await readFile(new URL("../../simix/src/pages/admin/emails.tsx", import.meta.url), "utf8");

  assert.match(route, /adminRouter\.get\("\/admin\/amoin\/followups", requireAdmin/);
  assert.match(route, /metadata\}->>'source' = 'amoin'/);
  assert.match(route, /metadata\}->>'type' = 'amoin_payment_followup'/);
  assert.match(route, /leftJoin\(usersTable/);
  assert.match(route, /leftJoin\(transactionsTable/);
  assert.match(route, /emailSendLogsTable/);
  assert.match(route, /hasMore: offset \+ rows\.length < total/);

  assert.match(api, /getAmoinFollowups: \(params\?/);
  assert.match(api, /"GET", `\/admin\/amoin\/followups\?\$\{q\}`/);
  assert.match(page, /function AmoinFollowupHistory\(\)/);
  assert.match(page, /adminApi\.getAmoinFollowups\(\{ limit: 25, offset: pageParam \}\)/);
  assert.match(page, /"Charger les suivantes"/);
  assert.match(page, /<AmoinFollowupHistory \/>/);
});
