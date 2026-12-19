export type CampaignRecipientRow = {
  id: string | null;
  email: string | null;
  fullName: string | null;
  status?: string | null;
};

export type CampaignRecipient = {
  id: string | null;
  email: string;
  fullName: string | null;
};

export function normalizeCampaignRecipientEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim();
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return null;

  const normalized = trimmed.toLowerCase();
  if (
    normalized.endsWith("@simix.site") ||
    normalized.endsWith("@example.com") ||
    normalized.endsWith("@test.com")
  ) {
    return null;
  }

  return trimmed;
}

export function resolveSelectedCampaignRecipients(
  rows: CampaignRecipientRow[],
  requestedIds: string[],
): CampaignRecipient[] {
  const selectedIds = new Set(requestedIds.filter(id => typeof id === "string" && id.trim()));

  return rows.flatMap(row => {
    if (!row.id || !selectedIds.has(row.id) || row.status === "Bloqué") return [];
    const email = normalizeCampaignRecipientEmail(row.email);
    return email ? [{ id: row.id, email, fullName: row.fullName }] : [];
  });
}
