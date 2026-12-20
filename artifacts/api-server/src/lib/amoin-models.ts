import { z } from "zod";

export const AMOIN_GROQ_MODEL_IDS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
] as const;

export const AMOIN_GROQ_MODELS = [
  { id: AMOIN_GROQ_MODEL_IDS[0], label: "GPT-OSS 120B", description: "Recommandé pour les e-mails professionnels" },
  { id: AMOIN_GROQ_MODEL_IDS[1], label: "GPT-OSS 20B", description: "Réponses plus rapides" },
] as const;

export const amoinGroqModelSchema = z.enum(AMOIN_GROQ_MODEL_IDS);
