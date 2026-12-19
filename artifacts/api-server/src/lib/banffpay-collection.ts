export interface BanffPayCollectionConfig {
  countryCode: string;
  currencyCode: "XOF" | "XAF";
  paymentCode: string;
  paymentProvider?: string;
  extraData?: Record<string, string>;
}

const COLLECTION_CONFIG: Record<string, Record<string, Omit<BanffPayCollectionConfig, "countryCode">>> = {
  BJ: {
    mtn: { currencyCode: "XOF", paymentCode: "110" },
    moov: { currencyCode: "XOF", paymentCode: "120" },
  },
  TG: {
    mtn: { currencyCode: "XOF", paymentCode: "130" },
    moov: { currencyCode: "XOF", paymentCode: "140" },
  },
  SN: {
    orange: { currencyCode: "XOF", paymentCode: "201", paymentProvider: "orange-senegal", extraData: { provider: "orange-senegal" } },
    wave: { currencyCode: "XOF", paymentCode: "201", paymentProvider: "wave-senegal", extraData: { provider: "wave-senegal" } },
  },
  CM: {
    mtn: { currencyCode: "XAF", paymentCode: "202", paymentProvider: "mtn-momo-cameroon", extraData: { provider: "mtn-momo-cameroon" } },
  },
  CI: {
    orange: { currencyCode: "XOF", paymentCode: "204" },
    moov: { currencyCode: "XOF", paymentCode: "204" },
    wave: { currencyCode: "XOF", paymentCode: "204" },
  },
  ML: {
    orange: { currencyCode: "XOF", paymentCode: "205", paymentProvider: "orange-mali", extraData: { provider: "orange-mali" } },
    moov: { currencyCode: "XOF", paymentCode: "205", paymentProvider: "moov-mali", extraData: { provider: "moov-mali" } },
  },
};

export class BanffPayCollectionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BanffPayCollectionConfigError";
  }
}

function canonicalOperator(operatorSlug: string): string {
  const slug = operatorSlug.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const candidate of ["mtn", "moov", "orange", "wave"]) {
    if (slug === candidate || slug.startsWith(candidate)) return candidate;
  }
  return slug;
}

export function isSupportedBanffPayCollectionRoute(
  countryCode: string,
  operatorSlug: string,
): boolean {
  const country = countryCode.trim().toUpperCase();
  const operator = canonicalOperator(operatorSlug);
  return Boolean(COLLECTION_CONFIG[country]?.[operator]);
}

function getIvoryCoastProvider(operator: string): string {
  const envName = `BANFFPAY_PROVIDER_CODE_CI_${operator.toUpperCase()}`;
  const value = process.env[envName]?.trim();
  if (!value) {
    throw new BanffPayCollectionConfigError(
      `Configurez ${envName} avec l’identifiant opérateur communiqué par BanffPay.`,
    );
  }
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(value)) {
    throw new BanffPayCollectionConfigError(`${envName} contient un format invalide.`);
  }
  return value;
}

export function resolveBanffPayCollectionConfig(
  countryCode: string,
  operatorSlug: string,
): BanffPayCollectionConfig {
  const country = countryCode.trim().toUpperCase();
  const operator = canonicalOperator(operatorSlug);
  const config = COLLECTION_CONFIG[country]?.[operator];
  if (!config) {
    throw new BanffPayCollectionConfigError(
      `BanffPay ne documente pas encore de recharge pour ${country} / ${operatorSlug}.`,
    );
  }
  if (country === "CI") {
    const provider = getIvoryCoastProvider(operator);
    return {
      countryCode: country,
      ...config,
      paymentProvider: provider,
      extraData: { provider },
    };
  }
  return { countryCode: country, ...config };
}

export function formatBanffPayMsisdn(phoneNumber: string, dialCode: string): string {
  const phone = phoneNumber.replace(/\D/g, "");
  const dial = dialCode.replace(/\D/g, "");
  if (!phone || !dial) throw new BanffPayCollectionConfigError("Le numéro de téléphone et l’indicatif sont requis.");

  const national = (phone.startsWith(dial) && phone.length > dial.length + 6
    ? phone.slice(dial.length)
    : phone).replace(/^0+/, "");
  const msisdn = `${dial}${national}`;
  if (msisdn.length < 8 || msisdn.length > 15) {
    throw new BanffPayCollectionConfigError("Le numéro Mobile Money n’a pas un format valide.");
  }
  return msisdn;
}

export function isValidBanffPayLocalAmount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
