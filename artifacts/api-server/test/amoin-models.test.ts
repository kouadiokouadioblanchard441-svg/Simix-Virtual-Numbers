import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { AMOIN_GROQ_MODELS, amoinGroqModelSchema } from "../src/lib/amoin-models";

test("Amoin exposes only the predefined Groq models", () => {
  assert.deepEqual(AMOIN_GROQ_MODELS.map(model => model.id), [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
  ]);
  for (const model of AMOIN_GROQ_MODELS) {
    assert.equal(amoinGroqModelSchema.parse(model.id), model.id);
  }
  assert.equal(amoinGroqModelSchema.safeParse("custom-model-id").success, false);
});

test("Amoin admin API validates and returns the predefined model list", async () => {
  const route = await readFile(new URL("../src/routes/amoin.ts", import.meta.url), "utf8");
  assert.match(route, /groqModel:\s*amoinGroqModelSchema/);
  assert.match(route, /availableGroqModels:\s*AMOIN_GROQ_MODELS/);
});
