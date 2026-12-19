export type EmailCampaignProgressStatus = "pending" | "failed" | "sent";

export function emailCampaignProgressStatus(input: {
  pending: number;
  failed: number;
}): EmailCampaignProgressStatus {
  if (input.pending > 0) return "pending";
  if (input.failed > 0) return "failed";
  return "sent";
}
