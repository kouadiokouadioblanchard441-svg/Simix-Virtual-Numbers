const PAYMENT_AGGREGATOR_PATTERN = /\b(?:FeexPay|Clapay|BanffPay)\b/gi;

export function neutralizePaymentAggregatorNames(text: string): string {
  return text
    .replace(/\b(paiement|dépôt|confirmation|annulation|demande|réponse|référence|code|lien sécurisé)\s+(?:FeexPay|Clapay|BanffPay)\b/gi, (_match, label: string) => {
      const prefix = label.toLocaleLowerCase("fr-FR");
      if (prefix === "paiement" || prefix === "dépôt") return `${label} via le prestataire de paiement`;
      return `${label} du prestataire de paiement`;
    })
    .replace(/\bpar\s+(?:FeexPay|Clapay|BanffPay)\b/gi, "par le prestataire de paiement")
    .replace(/\bvia\s+(?:FeexPay|Clapay|BanffPay)\b/gi, "via le prestataire de paiement")
    .replace(/\b(?:FeexPay|Clapay|BanffPay)\s+(?=(?:a|n['’]a|n'est|n’est|est|ouvre|prépare|enverra|accepte|refuse|n'a pas|n’a pas|ne prend|ne fournit|n’a fourni|n'a fourni)\b)/gi, (_match, offset: number, source: string) => {
      return offset === 0 || /[.!?]\s*$/.test(source.slice(0, offset))
        ? "Le prestataire de paiement "
        : "le prestataire de paiement ";
    })
    .replace(PAYMENT_AGGREGATOR_PATTERN, "prestataire de paiement");
}
