export type AmoinActivationBlockReason = "encryption" | "groq" | "email" | null;

export function amoinActivationBlockReason(input: {
  enabled: boolean;
  encryptionConfigured: boolean;
  groqKeyConfigured: boolean;
  groqModelConfigured: boolean;
  emailConfigured: boolean;
}): AmoinActivationBlockReason {
  if (!input.enabled) return null;
  if (!input.encryptionConfigured) return "encryption";
  if (!input.groqKeyConfigured || !input.groqModelConfigured) return "groq";
  if (!input.emailConfigured) return "email";
  return null;
}

export function shouldRunAmoinCycle(enabled: boolean): boolean {
  return enabled;
}

export function shouldRetryAmoinPaymentFollowup(input: {
  agentEnabled: boolean;
  paymentFollowupsEnabled: boolean;
}): boolean {
  return input.agentEnabled && input.paymentFollowupsEnabled;
}
