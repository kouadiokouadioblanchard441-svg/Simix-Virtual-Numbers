import assert from "node:assert/strict";
import test from "node:test";
import { generateAmoinDraft, validateAmoinDraft } from "../src/lib/amoin-copywriter";

function groqResponse(content: string, status = 200): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content } }],
  }), { status });
}

test("pending payment drafts distinguish waiting from failed and send no real request", async () => {
  let requestedUrl = "";
  let requestBody: Record<string, unknown> | undefined;
  const draft = await generateAmoinDraft(
    "payment_followup",
    { payment_status: "pending_over_3h" },
    { apiKey: "test-groq-key", model: "llama-test" },
    async (input, init) => {
      requestedUrl = String(input);
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return groqResponse(JSON.stringify({
        subject: "Suivi de votre recharge",
        body: "Votre recharge est toujours en attente. Le service client peut vous aider.",
      }));
    },
  );

  assert.equal(requestedUrl, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(draft.subject, "Suivi de votre recharge");
  assert.match(draft.body, /toujours en attente/);
  assert.equal(requestBody?.model, "llama-test");
  assert.deepEqual(requestBody?.response_format, { type: "json_object" });
  const messages = requestBody?.messages as Array<{ role: string; content: string }>;
  assert.match(messages[0].content, /jamais qu'il a échoué/);
  assert.equal(messages[1].content, JSON.stringify({
    task: "Rédiger un e-mail de suivi d'une recharge Simix.",
    payment_status: "pending_over_3h",
  }));
});

test("monthly drafts select a Simix virtual-number theme while verified prices remain server-owned", async () => {
  let requestBody: Record<string, unknown> | undefined;
  await generateAmoinDraft(
    "monthly_campaign",
    { month: "mars 2027" },
    { apiKey: "test-groq-key", model: "llama-test" },
    async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return groqResponse(JSON.stringify({
        subject: "Un numéro virtuel pour mieux séparer vos usages",
        body: "Découvrez l'utilité des numéros virtuels Simix pour recevoir des SMS.",
      }));
    },
  );

  const messages = requestBody?.messages as Array<{ role: string; content: string }>;
  assert.match(messages[0].content, /choisis toi-même chaque mois/);
  assert.match(messages[0].content, /N'écris aucun nom de pays ni montant/);
  assert.equal(messages[1].content, JSON.stringify({
    task: "Choisir et rédiger de façon autonome une campagne commerciale Simix sur les numéros virtuels.",
    month: "mars 2027",
  }));
});

test("invalid states, unsafe campaign prices, and oversized input are rejected", async () => {
  await assert.rejects(
    generateAmoinDraft("payment_followup", { payment_status: "completed" }, { apiKey: "key", model: "m" }, fetch),
    /invalid_payment_status/,
  );

  await assert.rejects(
    generateAmoinDraft(
      "monthly_campaign",
      { month: "avril" },
      { apiKey: "key", model: "m" },
      async () => groqResponse(JSON.stringify({ subject: "Offre", body: "Un numéro à 1500 FCFA." })),
    ),
    /unverified_campaign_price/,
  );

  await assert.rejects(
    generateAmoinDraft(
      "monthly_campaign",
      { month: "avril" },
      { apiKey: "key", model: "x".repeat(30_000) },
      async () => {
        throw new Error("The mock must not be called for oversized input");
      },
    ),
    /request_too_large/,
  );
});

test("provider failures are classified without exposing provider response bodies", async () => {
  await assert.rejects(
    generateAmoinDraft(
      "payment_followup",
      { payment_status: "failed" },
      { apiKey: "key", model: "m" },
      async () => new Response("private provider diagnostic", { status: 401 }),
    ),
    error => {
      assert.equal((error as Error).message, "provider_auth_rejected");
      assert.doesNotMatch((error as Error).message, /private provider diagnostic/);
      return true;
    },
  );

  for (const [status, reason] of [
    [400, "provider_request_rejected"],
    [429, "provider_rate_limited"],
    [503, "provider_server_error"],
  ] as const) {
    await assert.rejects(
      generateAmoinDraft(
        "payment_followup",
        { payment_status: "failed" },
        { apiKey: "key", model: "m" },
        async () => new Response("private provider diagnostic", { status }),
      ),
      error => (error as Error).message === reason,
    );
  }

  for (const [body, reason] of [
    [JSON.stringify({ error: { code: "model_decommissioned", message: "private provider diagnostic" } }), "provider_model_unavailable"],
    [JSON.stringify({ error: { param: "response_format", message: "private provider diagnostic" } }), "provider_json_mode_rejected"],
    [JSON.stringify({ error: { param: "messages", message: "private provider diagnostic" } }), "provider_messages_rejected"],
  ] as const) {
    await assert.rejects(
      generateAmoinDraft(
        "payment_followup",
        { payment_status: "failed" },
        { apiKey: "key", model: "m" },
        async () => new Response(body, { status: 400 }),
      ),
      error => {
        assert.equal((error as Error).message, reason);
        assert.doesNotMatch((error as Error).message, /private provider diagnostic/);
        return true;
      },
    );
  }

  await assert.rejects(
    generateAmoinDraft(
      "payment_followup",
      { payment_status: "failed" },
      { apiKey: "key", model: "m" },
      async () => {
        const error = new Error("network details");
        error.name = "TypeError";
        throw error;
      },
    ),
    /provider_network_error/,
  );

  await assert.rejects(
    generateAmoinDraft(
      "payment_followup",
      { payment_status: "failed" },
      { apiKey: "key", model: "m" },
      async () => {
        const error = new Error("timeout details");
        error.name = "TimeoutError";
        throw error;
      },
    ),
    /provider_timeout/,
  );
});

test("draft validation strips generated greetings and bounds plain-text fields", () => {
  const draft = validateAmoinDraft({
    subject: `Suivi\n${"<".repeat(200)}`,
    body: "Bonjour Awa,\nJe suis Amoin, responsable des ressources humaines chez Simix.\nNous sommes à votre disposition.",
  });
  assert.equal(draft.subject.includes("\n"), false);
  assert.ok(draft.subject.length <= 140);
  assert.equal(draft.body, "Nous sommes à votre disposition.");
  assert.throws(() => validateAmoinDraft({ subject: "", body: "" }), /empty_draft/);
});
