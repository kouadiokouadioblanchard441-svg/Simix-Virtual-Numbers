export type CampaignQueueRecipient = {
  id: string | null;
  email: string;
};

export function buildCampaignQueueItems(input: {
  campaignId: string;
  recipients: CampaignQueueRecipient[];
  from: string;
  subject: string;
  html: string;
  text?: string;
  scheduledAt: Date;
}) {
  return input.recipients.map(recipient => ({
    idempotencyKey: `campaign-${input.campaignId}-${recipient.id ?? recipient.email}`,
    toEmail: recipient.email,
    fromEmail: input.from,
    subject: input.subject,
    html: input.html,
    textContent: input.text,
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    retryable: false,
    nextRetryAt: input.scheduledAt,
    metadata: { type: "admin_campaign", campaignId: input.campaignId },
  }));
}
