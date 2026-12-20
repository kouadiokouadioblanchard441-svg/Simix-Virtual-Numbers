export type AmoinDraftTask = "payment_followup" | "monthly_campaign";
export type AmoinDraft = { subject: string; body: string };
export type AmoinGroqConfig = { apiKey: string; model: string };

const GROQ_CHAT_COMPLETIONS_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_INPUT_BYTES = 24_000;
const MAX_PROVIDER_RESPONSE_BYTES = 96_000;
const MAX_SUBJECT_LENGTH = 140;
const MAX_BODY_LENGTH = 5_000;
const UNVERIFIED_PRICE_PATTERN = /(?:\b\d[\d\s.,]*\s*(?:FCFA|CFA|XOF|EUR|euros?)\b|[€$]\s*\d)/i;

function classifyGroqHttpFailure(status: number, responseText = ""): string {
  if (status === 401 || status === 403) return "provider_auth_rejected";
  if (status === 429) return "provider_rate_limited";
  if (status === 400 || status === 404) {
    let providerError: { code?: unknown; param?: unknown; message?: unknown } = {};
    try {
      const payload = JSON.parse(responseText) as { error?: unknown };
      if (payload.error && typeof payload.error === "object" && !Array.isArray(payload.error)) {
        providerError = payload.error as typeof providerError;
      }
    } catch {
      // Keep the generic safe category when Groq does not return JSON.
    }

    const code = typeof providerError.code === "string" ? providerError.code.toLowerCase() : "";
    const param = typeof providerError.param === "string" ? providerError.param.toLowerCase() : "";
    const message = typeof providerError.message === "string" ? providerError.message.toLowerCase() : "";
    if (
      ["model_decommissioned", "model_not_found", "model_not_available", "invalid_model"].includes(code)
      || (/\bmodel\b/.test(message) && /\b(decommissioned|retired|not found|does not exist|not available)\b/.test(message))
    ) {
      return "provider_model_unavailable";
    }
    if (
      ["json_mode_not_supported", "response_format_not_supported", "unsupported_response_format"].includes(code)
      || param === "response_format"
      || (/json/.test(message) && /(unsupported|not supported|not available)/.test(message))
    ) {
      return "provider_json_mode_rejected";
    }
    if (param === "model") return "provider_model_rejected";
    if (param === "messages") return "provider_messages_rejected";
    return "provider_request_rejected";
  }
  if (status >= 500) return "provider_server_error";
  return `provider_http_${status}`;
}

function classifyGroqNetworkFailure(error: unknown): string {
  if (error && typeof error === "object" && "name" in error) {
    const name = String((error as { name?: unknown }).name);
    if (name === "TimeoutError" || name === "AbortError") return "provider_timeout";
  }
  return "provider_network_error";
}

function buildMessages(task: AmoinDraftTask, context: Record<string, unknown>): Array<{ role: "system" | "user"; content: string }> {
  if (task === "payment_followup") {
    const paymentStatus = context.payment_status;
    if (paymentStatus !== "failed" && paymentStatus !== "pending_over_3h") {
      throw new Error("invalid_payment_status");
    }

    return [
      {
        role: "system",
        content: [
          "Tu rédiges les e-mails professionnels de Simix en français.",
          "Retourne uniquement un objet JSON avec les chaînes subject et body.",
          "Utilise un ton professionnel, courtois, précis et naturel; évite le langage familier et les emojis.",
          "Pour un paiement pending_over_3h, dis qu'il est toujours en attente, jamais qu'il a échoué.",
          "Pour failed, indique seulement que la recharge n'a pas abouti, sans inventer de cause.",
          "Demande avec tact si la personne a rencontré une difficulté et propose de contacter le service client.",
          "Le serveur ajoutera la formule de salutation, le prénom, la présentation d'Amoin et sa signature.",
          "Commence directement par le contenu et ne répète pas ces éléments.",
          "N'inclus aucun code, PIN, lien de paiement, montant ou donnée personnelle. Ton clair, humain et concis.",
        ].join(" "),
      },
      {
        role: "user",
        content: JSON.stringify({
          task: "Rédiger un e-mail de suivi d'une recharge Simix.",
          payment_status: paymentStatus,
        }),
      },
    ];
  }

  return [
    {
      role: "system",
      content: [
        "Tu rédiges une campagne e-mail professionnelle en français pour Simix, un service de numéros virtuels et de réception de SMS.",
        "Tu es autonome : choisis toi-même chaque mois une idée et un angle commercial pertinents, puis rédige l'e-mail sans attendre de thème fourni par l'administrateur.",
        "Les campagnes doivent porter sur les numéros virtuels Simix : leur utilité, l'intérêt d'en avoir un, la réception de SMS et des exemples d'usages concrets.",
        "Mentionne Simix naturellement et donne envie de découvrir le service, sans pression ni promesse exagérée.",
        "Le serveur ajoutera à la fin des exemples exacts de pays, services et prix tirés du catalogue Simix; n'invente et ne reformule aucun chiffre, prix, pays, remise, récompense, condition commerciale, disponibilité, garantie ou fonctionnalité.",
        "N'écris aucun nom de pays ni montant dans le corps : le serveur ajoutera des exemples vérifiés du catalogue.",
        "N'affirme pas qu'un numéro fonctionne forcément sur tous les services tiers.",
        "Retourne uniquement un objet JSON avec les chaînes subject et body. Choisis une idée concrète et différente, garde le message concis, professionnel, courtois et en français soigné, sans langage familier ni emoji.",
        "Le serveur ajoute la salutation, la présentation d'Amoin et sa signature; commence directement par le contenu.",
      ].join(" "),
    },
    {
      role: "user",
      content: JSON.stringify({
        task: "Choisir et rédiger de façon autonome une campagne commerciale Simix sur les numéros virtuels.",
        month: String(context.month ?? "").slice(0, 20),
      }),
    },
  ];
}

function cleanSubject(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SUBJECT_LENGTH);
}

function cleanBody(value: unknown): string {
  return String(value ?? "")
    .replace(/\0/g, "")
    .trim()
    .replace(/^\s*(?:Bonjour|Bonsoir|Salut)(?:\s+[^,\n]{1,80})?\s*[,!:]\s*/i, "")
    .replace(/^\s*(?:Bonjour|Bonsoir|Salut)\s*\r?\n+/i, "")
    .replace(/^\s*Je suis Amoin[^.!?\n]*[.!?]\s*/i, "")
    .slice(0, MAX_BODY_LENGTH);
}

export function validateAmoinDraft(payload: unknown): AmoinDraft {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("invalid_draft");
  }
  const draft = payload as Record<string, unknown>;
  const subject = cleanSubject(draft.subject);
  const body = cleanBody(draft.body);
  if (!subject || !body) throw new Error("empty_draft");
  return { subject, body };
}

export async function generateAmoinDraft(
  task: AmoinDraftTask,
  context: Record<string, unknown>,
  groq: AmoinGroqConfig,
  fetcher: typeof fetch = fetch,
): Promise<AmoinDraft> {
  const apiKey = groq.apiKey.trim();
  const model = groq.model.trim();
  if (!apiKey || !model) throw new Error("provider_not_configured");

  const messages = buildMessages(task, context);
  const requestBody = JSON.stringify({
    model,
    messages,
    temperature: 0.35,
    max_tokens: 700,
    response_format: { type: "json_object" },
  });
  if (Buffer.byteLength(requestBody, "utf8") > MAX_INPUT_BYTES) {
    throw new Error("request_too_large");
  }

  let response: Response;
  try {
    response = await fetcher(GROQ_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: requestBody,
      signal: AbortSignal.timeout(25_000),
    });
  } catch (error) {
    throw new Error(classifyGroqNetworkFailure(error));
  }

  let responseText: string;
  try {
    responseText = await response.text();
  } catch {
    throw new Error("provider_response_read_failed");
  }
  if (Buffer.byteLength(responseText, "utf8") > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new Error("invalid_provider_response");
  }
  if (!response.ok) throw new Error(classifyGroqHttpFailure(response.status, responseText));

  let providerPayload: unknown;
  try {
    providerPayload = JSON.parse(responseText);
  } catch {
    throw new Error("invalid_provider_response");
  }

  let content: unknown;
  try {
    const choices = (providerPayload as { choices?: Array<{ message?: { content?: unknown } }> }).choices;
    content = choices?.[0]?.message?.content;
  } catch {
    throw new Error("invalid_provider_response");
  }
  if (typeof content !== "string") throw new Error("invalid_provider_response");

  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new Error("invalid_provider_response");
  }

  const draft = validateAmoinDraft(decoded);
  if (task === "monthly_campaign" && UNVERIFIED_PRICE_PATTERN.test(draft.body)) {
    throw new Error("unverified_campaign_price");
  }
  return draft;
}
