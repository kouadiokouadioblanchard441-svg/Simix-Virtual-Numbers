export type PaymentFollowupStatus = "failed" | "pending_over_3h";

export function classifyPaymentFollowup(
  status: string,
  createdAt: Date,
  now: Date,
  delayHours: number,
): PaymentFollowupStatus | null {
  if (status === "failed") return "failed";
  if (status !== "pending" || !Number.isFinite(createdAt.getTime())) return null;
  const safeDelayHours = Number.isInteger(delayHours) ? Math.max(1, Math.min(delayHours, 72)) : 3;
  const delayMs = safeDelayHours * 60 * 60 * 1000;
  return now.getTime() - createdAt.getTime() >= delayMs ? "pending_over_3h" : null;
}

export function remainingCampaignDailyAllowance(dailyLimit: number, queuedToday: number): number {
  const safeLimit = Number.isInteger(dailyLimit) ? Math.max(1, Math.min(dailyLimit, 500)) : 10;
  const safeQueued = Number.isInteger(queuedToday) ? Math.max(0, queuedToday) : 0;
  return Math.max(0, safeLimit - safeQueued);
}

export function missingAmoinRecipientIds<T extends { id: string }>(
  recipients: T[],
  existingUserIds: Set<string>,
): T[] {
  const seen = new Set(existingUserIds);
  return recipients.filter(recipient => {
    if (seen.has(recipient.id)) return false;
    seen.add(recipient.id);
    return true;
  });
}

export function requiredAmoinDailyCapacity(input: {
  pendingBacklog: number;
  untrackedCurrentRecipients: number;
  daysRemaining: number;
}): number {
  const days = Math.max(1, Math.floor(input.daysRemaining));
  const workload = Math.max(0, input.pendingBacklog) + Math.max(0, input.untrackedCurrentRecipients);
  return Math.ceil(workload / days);
}

export function paymentFollowupIdempotencyKey(transactionId: string): string {
  return `amoin-deposit-${transactionId}`;
}

export function campaignRecipientIdempotencyKey(campaignId: string, userId: string): string {
  return `campaign-${campaignId}-${userId}`;
}

export function campaignMonthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}
