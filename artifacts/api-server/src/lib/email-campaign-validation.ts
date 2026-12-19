const CAMPAIGN_TYPES = new Set([
  "info",
  "security",
  "bonus",
  "promotion",
  "system",
  "announcement",
]);
const ALLOWED_FIELDS = new Set([
  "subject",
  "body",
  "templateType",
  "recipientsType",
  "userIds",
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SUBJECT_LENGTH = 200;
const MAX_BODY_LENGTH = 20_000;
const MAX_MANUAL_RECIPIENTS = 5_000;

export function escapeCampaignText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export type EmailCampaignRequest = {
  subject: string;
  body: string;
  templateType: string;
  recipientsType: "all" | "specific";
  userIds?: string[];
};

export type EmailCampaignRequestResult =
  | { ok: true; value: EmailCampaignRequest }
  | { ok: false; error: string };

export function parseEmailCampaignRequest(input: unknown): EmailCampaignRequestResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Corps de requête invalide." };
  }

  const record = input as Record<string, unknown>;
  if (Object.hasOwn(record, "htmlContent")) {
    return { ok: false, error: "Le HTML est généré côté serveur; envoie uniquement le texte." };
  }

  const unknownField = Object.keys(record).find(field => !ALLOWED_FIELDS.has(field));
  if (unknownField) {
    return { ok: false, error: `Champ non autorisé : ${unknownField}.` };
  }

  if (typeof record.subject !== "string") {
    return { ok: false, error: "Sujet requis." };
  }
  const subject = record.subject.trim();
  if (!subject) return { ok: false, error: "Sujet requis." };
  if (subject.length > MAX_SUBJECT_LENGTH) {
    return { ok: false, error: `Le sujet ne peut pas dépasser ${MAX_SUBJECT_LENGTH} caractères.` };
  }

  if (typeof record.body !== "string") {
    return { ok: false, error: "Contenu texte requis." };
  }
  const body = record.body.trim();
  if (!body) return { ok: false, error: "Contenu texte requis." };
  if (body.length > MAX_BODY_LENGTH) {
    return { ok: false, error: `Le contenu ne peut pas dépasser ${MAX_BODY_LENGTH} caractères.` };
  }

  const templateType = record.templateType ?? "info";
  if (typeof templateType !== "string" || !CAMPAIGN_TYPES.has(templateType)) {
    return { ok: false, error: "Type de campagne invalide." };
  }

  const recipientsType = record.recipientsType ?? "all";
  if (recipientsType !== "all" && recipientsType !== "specific") {
    return { ok: false, error: "Mode de destinataires invalide." };
  }

  if (recipientsType === "all") {
    if (record.userIds !== undefined) {
      return { ok: false, error: "Les identifiants sont autorisés uniquement en sélection manuelle." };
    }
    return {
      ok: true,
      value: { subject, body, templateType, recipientsType },
    };
  }

  if (!Array.isArray(record.userIds) || record.userIds.length === 0) {
    return { ok: false, error: "Sélectionne au moins un destinataire." };
  }
  if (record.userIds.length > MAX_MANUAL_RECIPIENTS) {
    return { ok: false, error: `La sélection manuelle ne peut pas dépasser ${MAX_MANUAL_RECIPIENTS} destinataires.` };
  }
  if (record.userIds.some(id => typeof id !== "string" || !UUID_PATTERN.test(id))) {
    return { ok: false, error: "La sélection contient un identifiant utilisateur invalide." };
  }

  const userIds = [...new Set(record.userIds as string[])];
  return {
    ok: true,
    value: { subject, body, templateType, recipientsType, userIds },
  };
}
