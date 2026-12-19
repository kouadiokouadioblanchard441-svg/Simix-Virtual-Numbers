import { z } from "zod";

export const AMOIN_GROQ_MODEL_IDS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "mixtral-8x7b-32768",
] as const;

export const AMOIN_GROQ_MODELS = [
  { id: AMOIN_GROQ_MODEL_IDS[0], label: "Llama 3.3 70B", description: "Polyvalent, recommandé pour les e-mails professionnels" },
  { id: AMOIN_GROQ_MODEL_IDS[1], label: "Llama 3.1 8B", description: "Réponses plus rapides" },
  { id: AMOIN_GROQ_MODEL_IDS[2], label: "Mixtral 8x7B", description: "Contexte étendu" },
] as const;

export const amoinGroqModelSchema = z.enum(AMOIN_GROQ_MODEL_IDS);
