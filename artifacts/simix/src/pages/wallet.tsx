import { DepositOperatorOtp } from "@/components/deposit-operator-otp";
import { AppLayout } from "@/components/layout/app-layout";
import { AuthGuard } from "@/components/auth-guard";
import {
  useGetWallet, getGetWalletQueryKey,
  useRechargeWallet, getGetMeQueryKey,
  getListTransactionsQueryKey,
  getGetDashboardSummaryQueryKey,
} from "@workspace/api-client-react";
import { formatFCFA } from "@/lib/format";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft, CheckCircle2, Shield, Loader2,
  ChevronDown, Search, X, AlertCircle, Clock,
  Zap, Star, ChevronRight, Smartphone, Coins, RefreshCw,
} from "lucide-react";
import { CryptoDeposit } from "@/components/crypto-deposit";
import { useLocation } from "wouter";
import { useGoBack } from "@/hooks/use-go-back";
import { useState, useRef, useEffect, useCallback } from "react";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient, useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { WalletPendingOverlay } from "@/components/wallet-pending-overlay";
import { rechargeOutcome } from "@/lib/recharge-outcome";
import { neutralizePaymentAggregatorNames } from "@/lib/payment-copy";
import {
  clearPendingDeposit, loadPendingDeposit, savePendingDeposit, fetchPaymentOptions,
  readRechargeError, safeHttpsUrl, toDirectAction, type DirectAction,
} from "@/lib/clapay-direct";

/* ─── Types ─── */
interface DepositCountry {
  code: string;
  name: string;
  flag: string;
  dialCode: string;
  popular: boolean;
}

interface DepositMethod {
  id: string;
  slug: string;
  name: string;
  color: string;
  logoUrl?: string | null;
  description: string;
  recommended: boolean;
  minDeposit: number;
  feePercent: number;
}

/* ─── API helpers ─── */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

async function fetchDepositCountries(): Promise<DepositCountry[]> {
  const res = await fetch(`${BASE}/api/wallet/deposit-countries`, { credentials: "include" });
  if (!res.ok) throw new Error("Impossible de charger les pays");
  return res.json();
}

async function fetchMethodsForCountry(countryCode: string): Promise<DepositMethod[]> {
  const res = await fetch(`${BASE}/api/wallet/payment-methods?countryCode=${countryCode}`, { credentials: "include" });
  if (!res.ok) throw new Error("Impossible de charger les méthodes");
  return res.json();
}

interface CurrencyInfo {
  countryCode:  string;
  currencyCode: string;
  currencyName: string;
  clientRate:   number;
  realRate:     number;
  isXof:        boolean;
}

async function fetchCurrencyForCountry(countryCode: string): Promise<CurrencyInfo> {
  const res = await fetch(`${BASE}/api/currencies/country/${countryCode}`, { credentials: "include" });
  if (!res.ok) throw new Error("Devise introuvable");
  return res.json();
}

/* ─── Operator instructions map ─── */
const OPERATOR_INSTRUCTIONS: Record<string, (amount: number, phone: string, dialCode: string) => string[]> = {
  orange_money: (a, p, d) => [
    `Composez *144# depuis le numéro ${p ? `${d} ${p}` : "Orange enregistré"}`,
    "Sélectionnez « 1 » → Paiement",
    `Entrez le montant : ${a.toLocaleString("fr-FR")} FCFA`,
    "Autorisez la demande uniquement sur votre téléphone Orange Money, jamais avec votre PIN sur Simix",
  ],
  mtn_money: (a, p, d) => [
    `Une notification MoMo arrive sur ${p ? `${d} ${p}` : "votre téléphone MTN"}`,
    "Autorisez la demande dans le menu MTN MoMo sur votre téléphone, jamais avec votre PIN sur Simix",
    `Confirmez le paiement de ${a.toLocaleString("fr-FR")} FCFA`,
    "Conservez votre SMS de confirmation",
  ],
  wave: (a) => [
    "Ouvrez l'application Wave sur votre téléphone",
    "Allez dans « Mes demandes de paiement »",
    `Acceptez la demande de ${a.toLocaleString("fr-FR")} FCFA`,
    "Vous recevrez un SMS de confirmation",
  ],
  moov_money: (a, p, d) => [
    `Composez *155# depuis le numéro ${p ? `${d} ${p}` : "Moov enregistré"}`,
    "Choisissez « Payer une facture »",
    `Montant : ${a.toLocaleString("fr-FR")} FCFA`,
    "Autorisez la demande uniquement sur votre téléphone Moov Money, jamais avec votre PIN sur Simix",
  ],
  free_money: (a, p, d) => [
    `Composez *555# depuis ${p ? `${d} ${p}` : "votre Free"}`,
    "Choisissez « Paiement »",
    `Montant : ${a.toLocaleString("fr-FR")} FCFA`,
    "Autorisez la demande uniquement sur votre téléphone Free Money, jamais avec votre PIN sur Simix",
  ],
  mpesa: (a, p, d) => [
    `Notification M-Pesa envoyée sur ${p ? `${d} ${p}` : "votre téléphone"}`,
    "Autorisez la demande dans M-Pesa sur votre téléphone, jamais avec votre PIN sur Simix",
    `Confirmez le paiement de ${a.toLocaleString("fr-FR")} FCFA`,
    "SMS de confirmation M-Pesa reçu immédiatement",
  ],
  airtel_money: (a, p, d) => [
    `Composez *185# depuis ${p ? `${d} ${p}` : "votre Airtel"}`,
    "Sélectionnez « Make Payment »",
    `Entrez ${a.toLocaleString("fr-FR")} FCFA`,
    "Autorisez la demande uniquement sur votre téléphone Airtel Money, jamais avec votre PIN sur Simix",
  ],
};

function getInstructions(slug: string, amount: number, phone: string, dialCode: string, requiresOtp = false): string[] {
  if (requiresOtp) {
    return [
      "Obtenez un code OTP temporaire auprès de votre opérateur en suivant ses instructions ci-dessus.",
      "Saisissez ce code dans le champ « Code OTP opérateur ». Ne saisissez jamais votre PIN secret sur Simix.",
      "Vérifiez le numéro et le montant, puis appuyez sur « Confirmer le dépôt ».",
      "Attendez la confirmation du paiement avant de recommencer.",
    ];
  }
  const fn = OPERATOR_INSTRUCTIONS[slug];
  if (fn) return fn(amount, phone, dialCode);
  return [
    "Validez le paiement dans les 1-2 minutes après réception du SMS",
    "Autorisez la demande uniquement sur votre téléphone, jamais avec votre PIN sur Simix",
    `Confirmez le paiement de ${amount.toLocaleString("fr-FR")} FCFA`,
    "Conservez votre SMS de confirmation",
  ];
}

/* ─── Flag emoji from ISO code ─── */
function flagEmoji(code: string): string {
  return code.toUpperCase().replace(/./g, c =>
    String.fromCodePoint(0x1F1E6 - 65 + c.charCodeAt(0))
  );
}

/* ─── Flag image component (CDN + emoji fallback) ─── */
function FlagImg({ code, size = 20 }: { code: string; size?: number }) {
  const [err, setErr] = useState(false);
  const lower = code.toLowerCase();
  if (err) {
    return <span style={{ fontSize: size * 0.85, lineHeight: 1 }}>{flagEmoji(code)}</span>;
  }
  return (
    <img
      src={`https://flagcdn.com/${Math.round(size * 1.5)}x${size}.${lower}.png`}
      alt={lower}
      width={Math.round(size * 1.5)}
      height={size}
      className="rounded-[3px] object-cover flex-shrink-0"
      onError={() => setErr(true)}
      style={{ minWidth: Math.round(size * 1.5), maxHeight: size }}
    />
  );
}

/* ─── Local logo assets (slug → public path) ─── */
const LOGO_ASSETS: Record<string, string> = {
  orange_money:  "/logos/orange-money.svg",
  mtn_money:     "/logos/mtn-mobile-money.png",
  wave:          "/logos/wave.svg",
  moov_money:    "/logos/moov-money.png",
  free_money:    "/logos/free-money.svg",
  airtel_money:  "/logos/airtel-money.svg",
  mpesa:         "/logos/m-pesa.svg",
  vodacom_mpesa: "/logos/vodacom-mpesa.svg",
  zamtel:        "/logos/zamtel-kwacha.png",
  flooz:         "/logos/flooz.svg",
  tmoney:        "/logos/tmoney.svg",
  mvola:         "/logos/mvola.png",
  econet:        "/logos/ecocash.png",
};

/* ─── Operator logo ─── */
function MethodLogo({ method, size = 40 }: { method: Pick<DepositMethod, "name" | "color" | "logoUrl" | "slug">; size?: number }) {
  const [primaryErr, setPrimaryErr] = useState(false);
  const [localErr, setLocalErr]     = useState(false);

  const primary = method.logoUrl && !primaryErr ? method.logoUrl : null;
  const local   = !primary && LOGO_ASSETS[method.slug] && !localErr ? LOGO_ASSETS[method.slug] : null;
  const src     = primary ?? local;

  const wrapStyle = {
    width:           size,
    height:          size,
    borderRadius:    Math.round(size * 0.28),
    backgroundColor: `${method.color}22`,
    flexShrink:      0,
  } as const;

  if (src) {
    return (
      <div className="flex items-center justify-center overflow-hidden shadow-sm" style={wrapStyle}>
        <img
          src={src}
          alt={method.name}
          onError={() => primary ? setPrimaryErr(true) : setLocalErr(true)}
          className="object-contain"
          style={{ width: size * 0.85, height: size * 0.85 }}
        />
      </div>
    );
  }

  const initials = method.name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div
      className="flex items-center justify-center flex-shrink-0 shadow-sm font-black text-white"
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.28), background: method.color, fontSize: size * 0.32 }}
    >
      {initials}
    </div>
  );
}

/* ─── Country Selector (bottom-sheet style on mobile) ─── */
function CountrySelector({
  countries,
  selected,
  onSelect,
}: {
  countries: DepositCountry[];
  selected: DepositCountry | null;
  onSelect: (c: DepositCountry) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 80);
  }, [open]);

  const popular = countries.filter(c => c.popular);
  const rest = countries.filter(c => !c.popular);
  const filtered = search.trim()
    ? countries.filter(c =>
        c.name.toLowerCase().includes(search.toLowerCase()) ||
        c.code.toLowerCase().includes(search.toLowerCase()) ||
        c.dialCode.includes(search)
      )
    : null;

  function handleSelect(c: DepositCountry) {
    onSelect(c);
    setOpen(false);
    setSearch("");
  }

  return (
    <>
      {/* Trigger */}
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "w-full flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border-2 transition-all text-left",
          selected
            ? "border-primary/40 bg-primary/5"
            : "border-card-border bg-card hover:border-primary/30"
        )}
      >
        {selected ? (
          <div className="flex items-center gap-2.5 min-w-0">
            <FlagImg code={selected.code} size={18} />
            <span className="font-semibold text-foreground text-sm truncate">{selected.name}</span>
            <span className="text-muted-foreground text-xs font-mono flex-shrink-0 bg-secondary/60 px-1.5 py-0.5 rounded-md">{selected.dialCode}</span>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-muted-foreground text-sm">
            <span className="text-lg">🌍</span>
            <span>Sélectionnez votre pays</span>
          </div>
        )}
        <ChevronDown className="w-4 h-4 text-muted-foreground flex-shrink-0" />
      </button>

      {/* Bottom sheet overlay */}
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-end"
            style={{ background: "rgba(0,0,0,0.75)" }}
            onClick={() => { setOpen(false); setSearch(""); }}
          >
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 28, stiffness: 300 }}
              className="w-full max-w-md mx-auto bg-background rounded-t-3xl overflow-hidden flex flex-col"
              style={{ maxHeight: "85vh" }}
              onClick={e => e.stopPropagation()}
            >
              {/* Handle */}
              <div className="flex justify-center pt-3 pb-2 flex-shrink-0">
                <div className="w-10 h-1 bg-muted-foreground/25 rounded-full" />
              </div>

              {/* Header */}
              <div className="px-5 pb-3 flex-shrink-0">
                <h3 className="text-base font-bold text-foreground mb-3">Choisissez votre pays</h3>
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <input
                    ref={inputRef}
                    type="text"
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Rechercher un pays..."
                    className="w-full pl-9 pr-9 py-2.5 text-sm bg-card border border-card-border rounded-xl text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                  {search && (
                    <button onClick={() => setSearch("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* List */}
              <div className="flex-1 overflow-y-auto pb-6">
                {filtered ? (
                  filtered.length === 0 ? (
                    <div className="py-8 text-center text-sm text-muted-foreground">Aucun pays trouvé</div>
                  ) : (
                    <div className="px-3 space-y-0.5">
                      {filtered.map(c => (
                        <CountryRow key={c.code} country={c} selected={selected} onSelect={handleSelect} />
                      ))}
                    </div>
                  )
                ) : (
                  <>
                    {popular.length > 0 && (
                      <div className="px-5 mb-2">
                        <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-1.5">⭐ Populaires</p>
                        <div className="grid grid-cols-2 gap-2">
                          {popular.map(c => (
                            <button
                              key={c.code}
                              onClick={() => handleSelect(c)}
                              className={cn(
                                "flex items-center gap-2 px-3 py-2.5 rounded-xl border text-sm transition-all text-left",
                                selected?.code === c.code
                                  ? "border-primary/50 bg-primary/8 text-primary"
                                  : "border-card-border bg-card hover:bg-secondary/50 text-foreground"
                              )}
                            >
                              <FlagImg code={c.code} size={16} />
                              <span className="font-medium truncate">{c.name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {rest.length > 0 && (
                      <div className="px-3 mt-3">
                        <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest mb-1.5 px-2">Tous les pays</p>
                        <div className="space-y-0.5">
                          {rest.map(c => (
                            <CountryRow key={c.code} country={c} selected={selected} onSelect={handleSelect} />
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function CountryRow({ country, selected, onSelect }: { country: DepositCountry; selected: DepositCountry | null; onSelect: (c: DepositCountry) => void }) {
  const isSelected = selected?.code === country.code;
  return (
    <button
      type="button"
      onClick={() => onSelect(country)}
      className={cn(
        "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl transition-all text-sm",
        isSelected ? "bg-primary/10 text-primary" : "hover:bg-secondary/60 text-foreground"
      )}
    >
      <FlagImg code={country.code} size={18} />
      <span className="flex-1 font-medium text-left">{country.name}</span>
      <span className="text-xs text-muted-foreground font-mono">{country.dialCode}</span>
      {isSelected && <CheckCircle2 className="w-4 h-4 text-primary flex-shrink-0" />}
    </button>
  );
}

/* ─── Operator List (compact horizontal cards) ─── */
function OperatorList({
  methods,
  selected,
  onSelect,
}: {
  methods: DepositMethod[];
  selected: DepositMethod | null;
  onSelect: (m: DepositMethod) => void;
}) {
  return (
    <div className="space-y-2">
      {methods.map(m => {
        const isSelected = selected?.slug === m.slug;
        return (
          <motion.button
            key={m.slug}
            type="button"
            onClick={() => onSelect(m)}
            whileTap={{ scale: 0.98 }}
            className={cn(
              "w-full flex items-center gap-3 px-3.5 py-3 rounded-2xl border-2 transition-all text-left overflow-hidden relative",
              isSelected
                ? "shadow-lg"
                : "bg-card border-card-border hover:border-primary/20 hover:bg-secondary/30"
            )}
            style={isSelected ? {
              backgroundColor: `${m.color}10`,
              borderColor: `${m.color}60`,
              boxShadow: `0 4px 20px ${m.color}20`,
            } : {}}
          >
            {/* Colored glow when selected */}
            {isSelected && (
              <div
                className="absolute -right-8 -top-8 w-20 h-20 rounded-full blur-2xl opacity-20 pointer-events-none"
                style={{ backgroundColor: m.color }}
              />
            )}

            <MethodLogo method={m} size={42} />

            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={cn("text-sm font-bold", isSelected ? "text-foreground" : "text-foreground")}>{m.name}</span>
                {m.recommended && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-emerald-500/15 text-emerald-400 px-1.5 py-0.5 rounded-full font-semibold border border-emerald-500/15 flex-shrink-0">
                    <Star className="w-2.5 h-2.5" /> Top
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 mt-0.5">
                {m.minDeposit > 0 && (
                  <span className="text-[11px] text-muted-foreground/60 flex-shrink-0">
                    Min {m.minDeposit >= 1000 ? `${m.minDeposit / 1000}k` : m.minDeposit} F
                  </span>
                )}
                {m.feePercent > 0 && (
                  <span className="text-[11px] text-emerald-400/80 flex-shrink-0">+{m.feePercent}% frais</span>
                )}
                {m.feePercent === 0 && (
                  <span className="text-[11px] text-emerald-400/80 flex-shrink-0">Sans frais</span>
                )}
              </div>
            </div>

            <div className="flex-shrink-0">
              {isSelected ? (
                <motion.div
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  className="w-6 h-6 rounded-full flex items-center justify-center"
                  style={{ backgroundColor: m.color }}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-white" />
                </motion.div>
              ) : (
                <div className="w-6 h-6 rounded-full border-2 border-card-border" />
              )}
            </div>
          </motion.button>
        );
      })}
    </div>
  );
}

/* ─── Step Indicator ─── */
function StepBar({ step }: { step: 1 | 2 | 3 }) {
  const steps = [
    { n: 1, label: "Pays" },
    { n: 2, label: "Méthode" },
    { n: 3, label: "Montant" },
  ];
  return (
    <div className="flex items-center gap-0 w-full mt-4">
      {steps.map((s, i) => (
        <div key={s.n} className="flex items-center flex-1">
          <div className={cn(
            "flex items-center gap-1.5 text-xs font-semibold transition-all",
            step >= s.n ? "text-primary" : "text-muted-foreground/40"
          )}>
            <div className={cn(
              "w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold flex-shrink-0 transition-all",
              step > s.n ? "bg-primary text-white" : step === s.n ? "bg-primary/15 text-primary border border-primary/40" : "bg-card border border-card-border/40 text-muted-foreground/40"
            )}>
              {step > s.n ? <CheckCircle2 className="w-3 h-3" /> : s.n}
            </div>
            <span className="hidden sm:block">{s.label}</span>
          </div>
          {i < steps.length - 1 && (
            <div className={cn("flex-1 h-[2px] mx-2 rounded-full transition-all", step > s.n ? "bg-primary" : "bg-card-border/40")} />
          )}
        </div>
      ))}
    </div>
  );
}

/* ─── Quick amount presets ─── */
const QUICK_AMOUNTS = [500, 1000, 2000, 5000, 10000, 25000];

/* ─── Success Overlay ─── */
function SuccessOverlay({ amountXof, localAmount, currencyCode }: {
  amountXof: number;
  localAmount: number;
  currencyCode: string;
}) {
  const isFx = currencyCode !== "XOF" && currencyCode !== "XAF";
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.92)" }}
    >
      <motion.div
        initial={{ scale: 0.7, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ type: "spring", damping: 20 }}
        className="text-center px-8"
      >
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ delay: 0.1, type: "spring", damping: 14 }}
          className="w-24 h-24 rounded-full bg-emerald-500/20 border-4 border-emerald-500 flex items-center justify-center mx-auto mb-5"
        >
          <CheckCircle2 className="w-12 h-12 text-emerald-400" />
        </motion.div>
        <motion.div initial={{ opacity: 0, y: 15 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.25 }}>
          <p className="text-2xl font-black text-white mb-2">Paiement reçu !</p>
          {isFx && (
            <p className="text-zinc-400 text-sm mb-1">
              {localAmount.toLocaleString("fr-FR")} {currencyCode} converti en
            </p>
          )}
          <p className="text-emerald-400 font-bold text-xl mb-1">{formatFCFA(amountXof)}</p>
          <p className="text-muted-foreground text-sm">Votre solde a été crédité avec succès</p>
        </motion.div>
      </motion.div>
    </motion.div>
  );
}

/* ─── Main export ─── */
export default function Wallet() {
  return (
    <AuthGuard>
      <AppLayout showBottomNav={false}>
        <DepositContent />
      </AppLayout>
    </AuthGuard>
  );
}

type PaymentType = "mobile_money" | "crypto";

/* ─── Deposit Content ─── */
function DepositContent() {
  const [, setLocation] = useLocation();
  const goBack = useGoBack("/dashboard");
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const rechargeMutation = useRechargeWallet();

  const [paymentType, setPaymentType] = useState<PaymentType>("mobile_money");
  const [cryptoSuccess, setCryptoSuccess] = useState<{ amountFcfa: number } | null>(null);

  const [selectedCountry, setSelectedCountry] = useState<DepositCountry | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<DepositMethod | null>(null);
  const [phone, setPhone] = useState("");
  const [amount, setAmount] = useState("");
  const [showSuccess, setShowSuccess] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pendingDepositId, setPendingDepositId] = useState<string | null>(null);
  const [pendingPaymentUrl, setPendingPaymentUrl] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<DirectAction>({
    operatorPaymentUrl: null,
    paymentOtp: null,
    message: null,
    bankTransfer: null,
  });
  const [pendingAmbiguous, setPendingAmbiguous] = useState(false);
  const [pendingHidden, setPendingHidden] = useState(false);
  const [operatorOtp, setOperatorOtp] = useState("");
  const [otpRequestedFor, setOtpRequestedFor] = useState<string | null>(null);
  const [bankCode, setBankCode] = useState("");
  const [cardFirstName, setCardFirstName] = useState("");
  const [cardLastName, setCardLastName] = useState("");
  const [cardEmail, setCardEmail] = useState("");
  const [cardCity, setCardCity] = useState("");
  const [cardZip, setCardZip] = useState("");
  const [currencyInfo, setCurrencyInfo] = useState<CurrencyInfo | null>(null);

  /* Restore pending Clapay checkout if user navigated back from payment page */
  useEffect(() => {
    const stored = loadPendingDeposit();
    if (stored) {
      setPendingDepositId(stored.depositId);
      setPendingPaymentUrl(null);
      setPendingAction({
        operatorPaymentUrl: null,
        paymentOtp: null,
        message: stored.message ?? null,
        bankTransfer: null,
      });
    }
  }, []);

  const { data: wallet, isLoading: loadingWallet } = useGetWallet({ query: { queryKey: getGetWalletQueryKey() } });

  const { data: countries = [], isLoading: loadingCountries } = useQuery({
    queryKey: ["deposit-countries"],
    queryFn: fetchDepositCountries,
  });

  const { data: methods = [], isLoading: loadingMethods } = useQuery({
    queryKey: ["deposit-methods", selectedCountry?.code],
    queryFn: () => fetchMethodsForCountry(selectedCountry!.code),
    enabled: !!selectedCountry,
  });

  const optionsQuery = useQuery({
    queryKey: ["wallet-payment-options", selectedCountry?.code, selectedMethod?.slug],
    queryFn: () => fetchPaymentOptions(selectedCountry!.code, selectedMethod!.slug),
    enabled: !!selectedCountry && !!selectedMethod,
    retry: false,
    staleTime: 0,
  });
  const payOptions = optionsQuery.data;
  const optionsReady = !!payOptions && !optionsQuery.isFetching && !optionsQuery.isError;
  const paymentSelectionKey = `${selectedCountry?.code ?? ""}:${selectedMethod?.slug ?? ""}`;
  const requiresOtp = payOptions?.requiresOtp === true || otpRequestedFor === paymentSelectionKey;

  /* Never keep the operator OTP across country/operator changes */
  useEffect(() => {
    setOperatorOtp("");
    setOtpRequestedFor(null);
    setBankCode("");
    setCardFirstName("");
    setCardLastName("");
    setCardEmail("");
    setCardCity("");
    setCardZip("");
  }, [selectedCountry?.code, selectedMethod?.slug]);

  const prevCountry = useRef<string | null>(null);
  useEffect(() => {
    if (selectedCountry?.code !== prevCountry.current) {
      setSelectedMethod(null);
      setCurrencyInfo(null);
      prevCountry.current = selectedCountry?.code ?? null;
      if (selectedCountry?.code) {
        fetchCurrencyForCountry(selectedCountry.code)
          .then(setCurrencyInfo)
          .catch(() => setCurrencyInfo(null));
      }
    }
  }, [selectedCountry]);

  const parsedAmount = parseInt(amount.replace(/\D/g, ""), 10) || 0;

  /* ── FX calculation ── */
  const isFxCurrency = !!currencyInfo && !currencyInfo.isXof;
  const clientRate   = currencyInfo?.clientRate ?? 1;
  const currencyCode = currencyInfo?.currencyCode ?? "XOF";
  const amountXof    = isFxCurrency ? Math.floor(parsedAmount * clientRate) : parsedAmount;
  const currencyLabel = currencyCode;

  const feePercent = selectedMethod?.feePercent ?? 0;
  const feeAmount  = Math.round(amountXof * feePercent / 100);
  const totalAmount = amountXof + feeAmount;
  const minDeposit = selectedMethod?.minDeposit ?? 500;
  /* Minimum displayed in local currency */
  const minLocal   = isFxCurrency ? Math.ceil(minDeposit / clientRate) : minDeposit;
  const amountValid = amountXof >= minDeposit;
  const isNigeriaBankMethod = selectedMethod?.slug === "bank_transfer_ng" || selectedMethod?.slug === "pay_with_bank_ng";
  const isPayWithBank = selectedMethod?.slug === "pay_with_bank_ng";
  const isCardMethod = selectedMethod?.slug === "feexpay_card";
  const isPiSpiMethod = selectedMethod?.slug === "feexpay_pi_spi";
  const phoneRequired = !isNigeriaBankMethod;
  const nameDetailsValid = !(isCardMethod || isPiSpiMethod) || (
    cardFirstName.trim().length > 0 &&
    cardLastName.trim().length > 0
  );
  const cardDetailsValid = !isCardMethod || (
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cardEmail.trim()) &&
    cardCity.trim().length > 0 &&
    cardZip.trim().length > 0
  );
  const canConfirm =
    !!selectedCountry &&
    !!selectedMethod &&
    (!phoneRequired || phone.replace(/\D/g, "").length >= 6) &&
    (!isPayWithBank || (!!bankCode && !!payOptions?.banks.some(bank => bank.code === bankCode))) &&
    nameDetailsValid &&
    cardDetailsValid &&
    amountValid &&
    !confirming &&
    optionsReady &&
    (!requiresOtp || operatorOtp.trim().length > 0);

  const dialCode = selectedCountry?.dialCode ?? "";

  /* Step indicator */
  const currentStep: 1 | 2 | 3 = !selectedCountry ? 1 : !selectedMethod ? 2 : 3;

  const handleDepositSuccess = useCallback(() => {
    clearPendingDeposit();
    setPendingDepositId(null);
    setPendingPaymentUrl(null);
    setPendingHidden(false);
    setShowSuccess(true);
    queryClient.invalidateQueries({ queryKey: getGetWalletQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListTransactionsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
    setTimeout(() => setLocation("/dashboard"), 2500);
  }, [queryClient, setLocation]);

  const handleDepositFailed = useCallback(() => {
    clearPendingDeposit();
    setPendingDepositId(null);
    setPendingPaymentUrl(null);
    setPendingHidden(false);
    queryClient.invalidateQueries({ queryKey: getGetWalletQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListTransactionsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
    toast({ variant: "destructive", title: "Paiement échoué", description: "Le paiement n'a pas pu être confirmé. Veuillez réessayer." });
  }, [toast, queryClient]);

  async function handleConfirm() {
    if (!canConfirm || !selectedMethod || !selectedCountry) return;
    setConfirming(true);
    const otpToSend = requiresOtp ? operatorOtp.trim() : undefined;
    setOperatorOtp("");
    try {
      const result = await rechargeMutation.mutateAsync({
        data: {
          amount: parsedAmount,
          methodSlug: selectedMethod.slug,
          phoneNumber: phone,
          countryCode: selectedCountry.code,
          dialCode: selectedCountry.dialCode,
          currencyCode: currencyCode !== "XOF" ? currencyCode : undefined,
          operatorOtp: otpToSend,
          bankCode: isPayWithBank ? bankCode : undefined,
          firstName: isCardMethod || isPiSpiMethod ? cardFirstName.trim() : undefined,
          lastName: isCardMethod || isPiSpiMethod ? cardLastName.trim() : undefined,
          email: isCardMethod ? cardEmail.trim() : undefined,
          city: isCardMethod ? cardCity.trim() : undefined,
          zip: isCardMethod ? cardZip.trim() : undefined,
        },
      });

      const outcome = rechargeOutcome(result);
      if (outcome.state === "failed") {
        handleDepositFailed();
        return;
      }
      if (outcome.state === "pending" && outcome.depositId) {
        const act = toDirectAction(result);
        const payUrl = act.operatorPaymentUrl ? null : safeHttpsUrl(result.payment_url);
        savePendingDeposit({
          depositId: outcome.depositId,
          message: act.message,
          methodSlug: selectedMethod.slug,
          methodName: selectedMethod.name,
          methodColor: selectedMethod.color,
          localAmount: parsedAmount,
          currencyCode,
        });
        setPendingPaymentUrl(payUrl);
        setPendingAction(act);
        setPendingAmbiguous(false);
        setPendingHidden(false);
        setPendingDepositId(outcome.depositId);
        /* Direct API payment: never redirect automatically */
        return;
      }

      if (outcome.state === "completed") {
        handleDepositSuccess();
        return;
      }
      throw new Error("Le paiement n'est pas confirmé. Vérifiez l'historique avant de réessayer.");
    } catch (e: unknown) {
      const info = readRechargeError(e);
      if (info.pending && info.depositId && selectedMethod) {
        savePendingDeposit({
          depositId: info.depositId,
          message: info.action.message,
          methodSlug: selectedMethod.slug, methodName: selectedMethod.name, methodColor: selectedMethod.color,
          localAmount: parsedAmount, currencyCode,
        });
        setPendingPaymentUrl(null);
        setPendingAction(info.action);
        setPendingAmbiguous(info.status === 502);
        setPendingHidden(false);
        setPendingDepositId(info.depositId);
      } else {
        if (info.requiresOtp && (info.status === 400 || info.status === 422)) {
          setOtpRequestedFor(paymentSelectionKey);
        }
        toast({ variant: "destructive", title: "Paiement non abouti", description: neutralizePaymentAggregatorNames(info.message) });
      }
    } finally {
      setConfirming(false);
    }
  }

  const handleCryptoSuccess = useCallback((amountFcfa: number) => {
    setCryptoSuccess({ amountFcfa });
    queryClient.invalidateQueries({ queryKey: getGetWalletQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
    queryClient.invalidateQueries({ queryKey: getListTransactionsQueryKey() });
    queryClient.invalidateQueries({ queryKey: getGetDashboardSummaryQueryKey() });
    setTimeout(() => setLocation("/dashboard"), 3000);
  }, [queryClient, setLocation]);

  return (
    <div className="flex-1 w-full bg-background overflow-y-auto overflow-x-hidden relative">
      {/* ── MM Success overlay ── */}
      {showSuccess && (
        <SuccessOverlay
          amountXof={totalAmount}
          localAmount={parsedAmount}
          currencyCode={currencyCode}
        />
      )}

      {/* ── Crypto success overlay ── */}
      {cryptoSuccess && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: "rgba(0,0,0,0.92)" }}
        >
          <motion.div
            initial={{ scale: 0.7, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ type: "spring", damping: 20 }}
            className="text-center px-8"
          >
            <motion.div
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ delay: 0.1, type: "spring", damping: 14 }}
              className="w-24 h-24 rounded-full bg-emerald-500/20 border-4 border-emerald-500 flex items-center justify-center mx-auto mb-5"
            >
              <CheckCircle2 className="w-12 h-12 text-emerald-400" />
            </motion.div>
            <motion.div initial={{ opacity: 0, y: 15 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.25 }}>
              <p className="text-2xl font-black text-white mb-2">Paiement crypto reçu !</p>
              <p className="text-emerald-400 font-bold text-xl mb-1">{formatFCFA(cryptoSuccess.amountFcfa)}</p>
              <p className="text-muted-foreground text-sm">Votre solde a été crédité avec succès</p>
            </motion.div>
          </motion.div>
        </motion.div>
      )}

      {pendingDepositId && (
        <WalletPendingOverlay
          localAmount={loadPendingDeposit()?.localAmount ?? parsedAmount}
          currencyCode={loadPendingDeposit()?.currencyCode ?? currencyCode}
          methodName={loadPendingDeposit()?.methodName ?? selectedMethod?.name ?? ""}
          methodColor={loadPendingDeposit()?.methodColor ?? selectedMethod?.color ?? "#7C3AED"}
          paymentUrl={pendingPaymentUrl}
          initialAction={pendingAction}
          ambiguous={pendingAmbiguous}
          hidden={pendingHidden}
          depositId={pendingDepositId}
          onSuccess={handleDepositSuccess}
          onFailed={handleDepositFailed}
          onHide={() => setPendingHidden(true)}
          onCancelled={() => {
            clearPendingDeposit(); setPendingDepositId(null); setPendingPaymentUrl(null); setPendingHidden(false);
            queryClient.invalidateQueries({ queryKey: getListTransactionsQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetWalletQueryKey() });
            toast({ title: "Paiement annulé", description: "La demande a été annulée." });
          }}
        />
      )}

      {pendingDepositId && pendingHidden && (
        <div className="mx-4 mt-3 flex items-center gap-3 p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30" data-testid="banner-pending-deposit">
          <Clock className="w-4 h-4 text-amber-300 flex-shrink-0" />
          <p className="text-xs text-amber-200 flex-1">Un paiement est en attente de validation.</p>
          <button type="button" onClick={() => setPendingHidden(false)} data-testid="button-resume-pending"
            className="text-xs font-bold text-amber-300 underline underline-offset-2">Reprendre</button>
        </div>
      )}

      {/* ── Header ── */}
      <div className="sticky top-0 z-20 bg-background/95 backdrop-blur-md border-b border-card-border/30 px-5 pt-5 pb-4">
        <div className="flex items-center justify-between mb-4">
          <button
            onClick={goBack}
            className="w-9 h-9 bg-card border border-card-border rounded-xl flex items-center justify-center text-foreground hover:bg-secondary transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <div className="text-center">
            <h1 className="text-sm font-bold text-foreground">Recharger mon compte</h1>
          </div>

          <div className="bg-card border border-card-border rounded-xl px-3 py-1.5 flex items-center gap-1.5">
            <div className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
            <span className="text-xs font-bold text-foreground tabular-nums">
              {loadingWallet ? "…" : formatFCFA(wallet?.balance ?? 0)}
            </span>
          </div>
        </div>

        {/* ── Payment method type tabs ── */}
        <div className="flex gap-2 p-1 bg-card border border-card-border rounded-2xl">
          <button
            type="button"
            onClick={() => setPaymentType("mobile_money")}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 py-2 rounded-xl text-xs font-bold transition-all",
              paymentType === "mobile_money"
                ? "bg-background text-foreground shadow-sm border border-card-border"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Smartphone className="w-3.5 h-3.5" />
            Paiements
          </button>
          <button
            type="button"
            onClick={() => setPaymentType("crypto")}
            className={cn(
              "flex-1 flex items-center justify-center gap-2 py-2 rounded-xl text-xs font-bold transition-all",
              paymentType === "crypto"
                ? "bg-background text-foreground shadow-sm border border-card-border"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <Coins className="w-3.5 h-3.5" />
            Crypto (USDT)
          </button>
        </div>

        {/* Step bar — only for Mobile Money */}
        {paymentType === "mobile_money" && <StepBar step={currentStep} />}
      </div>

      {/* ── Crypto content ── */}
      {paymentType === "crypto" && (
        <div className="px-4 pt-5 pb-24">
          <CryptoDeposit
            onSuccess={handleCryptoSuccess}
            onCancel={goBack}
          />
        </div>
      )}

      {/* ── Mobile Money content ── */}
      {paymentType === "mobile_money" && <div className="px-4 pt-5 pb-44 space-y-5">

        {/* ÉTAPE 1 — Pays */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div className={cn(
              "w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold",
              selectedCountry ? "bg-primary text-white" : "bg-primary/15 text-primary border border-primary/30"
            )}>
              {selectedCountry ? <CheckCircle2 className="w-3 h-3" /> : "1"}
            </div>
            <p className="text-xs font-bold text-foreground uppercase tracking-wider">Votre pays</p>
          </div>

          {loadingCountries ? (
            <div className="h-12 bg-card border border-card-border rounded-2xl animate-pulse" />
          ) : countries.length === 0 ? (
            <div className="flex items-center gap-2 p-3.5 bg-emerald-500/10 border border-emerald-500/20 rounded-2xl text-sm text-emerald-400">
              <AlertCircle className="w-4 h-4 flex-shrink-0" />
              <span className="text-xs">Aucun pays configuré. Contactez l'administrateur.</span>
            </div>
          ) : (
            <CountrySelector countries={countries} selected={selectedCountry} onSelect={setSelectedCountry} />
          )}
        </div>

        {/* ÉTAPE 2 — Opérateur */}
        <AnimatePresence>
          {selectedCountry && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.2 }}
              className="space-y-2"
            >
              <div className="flex items-center gap-2">
                <div className={cn(
                  "w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold",
                  selectedMethod ? "bg-primary text-white" : "bg-primary/15 text-primary border border-primary/30"
                )}>
                  {selectedMethod ? <CheckCircle2 className="w-3 h-3" /> : "2"}
                </div>
                <p className="text-xs font-bold text-foreground uppercase tracking-wider">Mode de paiement</p>
              </div>

              {loadingMethods ? (
                <div className="space-y-2">
                  {[0, 1, 2].map(i => (
                    <div key={i} className="h-16 bg-card border border-card-border rounded-2xl animate-pulse" />
                  ))}
                </div>
              ) : methods.length === 0 ? (
                <div className="flex items-center gap-2 p-3.5 bg-secondary/50 border border-card-border rounded-2xl text-sm text-muted-foreground">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  <span className="text-xs">Aucune méthode disponible pour ce pays.</span>
                </div>
              ) : (
                <OperatorList methods={methods} selected={selectedMethod} onSelect={setSelectedMethod} />
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {/* ÉTAPE 3 — Montant + Téléphone */}
        <AnimatePresence>
          {selectedMethod && (
            <motion.div
              key={selectedMethod.slug}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.2 }}
              className="space-y-4"
            >
              <div className="flex items-center gap-2">
                <div className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold bg-primary/15 text-primary border border-primary/30">3</div>
                <p className="text-xs font-bold text-foreground uppercase tracking-wider">Détails du paiement</p>
              </div>

              {/* Phone is not required for Nigerian bank deposits */}
              {phoneRequired && <div className="space-y-1.5">
                <label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide px-0.5">
                  {isCardMethod ? "Téléphone du titulaire" : "Numéro de téléphone"}
                </label>
                <div className="flex gap-0 rounded-2xl overflow-hidden border border-card-border bg-card focus-within:border-primary/50 transition-all shadow-sm">
                  <div className="flex items-center gap-2 px-3 py-3 bg-secondary/40 border-r border-card-border flex-shrink-0">
                    <FlagImg code={selectedCountry!.code} size={16} />
                    <span className="text-sm font-bold text-foreground font-mono">{dialCode}</span>
                  </div>
                  <input
                    type="tel"
                    inputMode="numeric"
                    value={phone}
                    onChange={e => setPhone(e.target.value.replace(/\D/g, "").slice(0, 12))}
                    placeholder={selectedCountry?.code === "NG" ? "801 234 5678" : "07 00 00 00 00"}
                    className="flex-1 px-3 py-3 text-sm font-semibold text-foreground bg-transparent focus:outline-none placeholder:font-normal placeholder:text-muted-foreground"
                  />
                  {phone && (
                    <button onClick={() => setPhone("")} className="pr-3 text-muted-foreground hover:text-foreground">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>}

              {(isCardMethod || isPiSpiMethod) && (
                <div className="space-y-3 rounded-2xl border border-card-border bg-card/60 p-3">
                  <p className="text-xs font-bold text-foreground">
                    {isPiSpiMethod ? "Informations pour le paiement PI SPI" : "Informations pour le paiement sécurisé"}
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    <input value={cardFirstName} onChange={e => setCardFirstName(e.target.value)}
                      autoComplete="given-name" maxLength={80} placeholder="Prénom"
                      className="min-w-0 rounded-xl border border-card-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary/50" />
                    <input value={cardLastName} onChange={e => setCardLastName(e.target.value)}
                      autoComplete="family-name" maxLength={80} placeholder="Nom"
                      className="min-w-0 rounded-xl border border-card-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary/50" />
                  </div>
                  {isCardMethod && <>
                    <input type="email" value={cardEmail} onChange={e => setCardEmail(e.target.value)}
                      autoComplete="email" maxLength={160} placeholder="Adresse e-mail"
                      className="w-full rounded-xl border border-card-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary/50" />
                    <div className="grid grid-cols-2 gap-2">
                      <input value={cardCity} onChange={e => setCardCity(e.target.value)}
                        autoComplete="address-level2" maxLength={100} placeholder="Ville"
                        className="min-w-0 rounded-xl border border-card-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary/50" />
                      <input value={cardZip} onChange={e => setCardZip(e.target.value)}
                        autoComplete="postal-code" maxLength={20} placeholder="Code postal"
                        className="min-w-0 rounded-xl border border-card-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary/50" />
                    </div>
                  </>}
                </div>
              )}

              {/* Payment options (gateway-resolved by the server) */}
              {optionsQuery.isLoading || optionsQuery.isFetching ? (
                <div className="h-12 bg-card border border-card-border rounded-2xl animate-pulse" data-testid="status-options-loading" />
              ) : optionsQuery.isError ? (
                <div className="flex items-center gap-2 p-3 rounded-2xl bg-rose-500/10 border border-rose-500/30" data-testid="status-options-error">
                  <AlertCircle className="w-4 h-4 text-rose-300 flex-shrink-0" />
                  <p className="text-xs text-rose-300 flex-1 break-words">{neutralizePaymentAggregatorNames((optionsQuery.error as Error)?.message || "Vérification impossible.")}</p>
                  <button type="button" onClick={() => optionsQuery.refetch()} data-testid="button-retry-options"
                    className="flex items-center gap-1 text-xs font-bold text-rose-200 underline underline-offset-2">
                    <RefreshCw className="w-3 h-3" /> Réessayer
                  </button>
                </div>
              ) : optionsReady ? (
                <>
                  {payOptions?.instruction && (
                    <div className="p-3 rounded-2xl bg-secondary/40 border border-card-border/60" data-testid="text-operator-instruction">
                      <p className="text-xs text-foreground/90 whitespace-pre-line break-words">{neutralizePaymentAggregatorNames(payOptions.instruction)}</p>
                    </div>
                  )}
                </>
              ) : null}

              {isPayWithBank && optionsReady && (
                <div className="space-y-1.5">
                  <label htmlFor="feexpay-ng-bank" className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide px-0.5">
                    Banque nigériane
                  </label>
                  <select id="feexpay-ng-bank" value={bankCode} onChange={e => setBankCode(e.target.value)}
                    className="w-full rounded-2xl border border-card-border bg-card px-3 py-3 text-sm text-foreground outline-none focus:border-primary/50"
                    data-testid="select-feexpay-ng-bank">
                    <option value="">Choisissez une banque</option>
                    {(payOptions?.banks ?? []).map(bank => <option key={bank.code} value={bank.code}>{bank.name}</option>)}
                  </select>
                </div>
              )}

              {requiresOtp && (
                <DepositOperatorOtp value={operatorOtp} onChange={setOperatorOtp} disabled={confirming} />
              )}

              {/* Amount */}
              <div className="space-y-1.5">
                <label className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide px-0.5">
                  Montant {isFxCurrency && <span className="text-primary normal-case">· en {currencyInfo?.currencyName}</span>}
                </label>
                <div className="flex gap-0 rounded-2xl overflow-hidden border border-card-border bg-card focus-within:border-primary/50 transition-all shadow-sm">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={amount}
                    onChange={e => setAmount(e.target.value.replace(/\D/g, ""))}
                    placeholder={`${minLocal.toLocaleString("fr-FR")} minimum`}
                    className="flex-1 px-4 py-3 text-sm font-bold text-foreground bg-transparent focus:outline-none placeholder:font-normal placeholder:text-muted-foreground"
                  />
                  <div className="flex items-center px-3.5 bg-secondary/40 border-l border-card-border">
                    <span className="text-xs font-bold text-muted-foreground">{currencyLabel}</span>
                  </div>
                </div>

                {/* Validation error */}
                {parsedAmount > 0 && !amountValid && (
                  <motion.p
                    initial={{ opacity: 0, y: -4 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="text-xs text-rose-400 flex items-center gap-1 px-1"
                  >
                    <AlertCircle className="w-3 h-3 flex-shrink-0" />
                    Minimum : {minLocal.toLocaleString("fr-FR")} {currencyLabel}
                    {isFxCurrency && <span className="text-zinc-500"> (≈ {minDeposit.toLocaleString("fr-FR")} FCFA)</span>}
                  </motion.p>
                )}

                {/* FX conversion preview */}
                <AnimatePresence>
                  {isFxCurrency && parsedAmount > 0 && (
                    <motion.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className="rounded-xl bg-violet-500/8 border border-violet-500/20 px-4 py-3 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2">
                        <div className="w-5 h-5 rounded-full bg-violet-500/20 flex items-center justify-center flex-shrink-0">
                          <span className="text-[9px] font-bold text-violet-400">FX</span>
                        </div>
                        <div>
                          <p className="text-xs font-semibold text-foreground">
                            {parsedAmount.toLocaleString("fr-FR")} {currencyCode}
                          </p>
                          <p className="text-[10px] text-muted-foreground">taux : 1 {currencyCode} = {clientRate} FCFA</p>
                        </div>
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-bold text-violet-400">{amountXof.toLocaleString("fr-FR")} FCFA</p>
                        <p className="text-[10px] text-muted-foreground">crédité sur votre compte</p>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Quick amount presets */}
                <div className="flex gap-2 flex-wrap pt-1">
                  {QUICK_AMOUNTS.filter(a => a >= minLocal).map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAmount(String(preset))}
                      className={cn(
                        "px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all",
                        parsedAmount === preset
                          ? "bg-primary/15 border-primary/40 text-primary"
                          : "bg-card border-card-border text-muted-foreground hover:border-primary/20 hover:text-foreground"
                      )}
                    >
                      {preset >= 1000 ? `${preset / 1000}k` : preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Summary card */}
              <AnimatePresence>
                {parsedAmount > 0 && amountValid && (
                  <motion.div
                    initial={{ opacity: 0, scale: 0.97 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.97 }}
                    className="rounded-2xl overflow-hidden border border-card-border shadow-sm"
                    style={{ background: `linear-gradient(135deg, ${selectedMethod.color}08, ${selectedMethod.color}04)` }}
                  >
                    <div className="px-4 py-2.5 border-b border-card-border/60 flex items-center gap-2">
                      <MethodLogo method={selectedMethod} size={22} />
                      <span className="text-xs font-bold text-foreground">{selectedMethod.name}</span>
                      <div className="ml-auto text-[10px] text-muted-foreground/60 flex items-center gap-1">
                        <Zap className="w-3 h-3" /> Instantané
                      </div>
                    </div>
                    <div className="divide-y divide-card-border/40">
                      {[
                        {
                          label: isFxCurrency ? `Montant (${currencyCode})` : "Montant",
                          value: isFxCurrency
                            ? `${parsedAmount.toLocaleString("fr-FR")} ${currencyCode} → ${amountXof.toLocaleString("fr-FR")} FCFA`
                            : `${parsedAmount.toLocaleString("fr-FR")} FCFA`,
                          highlight: false,
                        },
                        { label: `Frais (${feePercent}%)`, value: feeAmount === 0 ? "Gratuit ✓" : `${feeAmount.toLocaleString("fr-FR")} FCFA`, highlight: false, green: feeAmount === 0 },
                        { label: "Total crédité", value: `${totalAmount.toLocaleString("fr-FR")} FCFA`, highlight: true },
                      ].map(row => (
                        <div key={row.label} className="flex items-center justify-between px-4 py-2.5 text-sm">
                          <span className="text-muted-foreground">{row.label}</span>
                          <span className={cn(
                            "font-bold",
                            row.highlight ? "text-foreground text-base" : row.green ? "text-emerald-400" : "text-foreground"
                          )}>
                            {row.value}
                          </span>
                        </div>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Instructions */}
              <AnimatePresence>
                {parsedAmount > 0 && amountValid && (!phoneRequired || phone.replace(/\D/g, "").length >= 6) && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    className="bg-secondary/30 border border-card-border/50 rounded-2xl p-4"
                  >
                    <p className="text-xs font-bold text-foreground mb-3 flex items-center gap-1.5">
                      <ChevronRight className="w-3.5 h-3.5 text-primary" />
                      Suivez ces étapes pour payer
                    </p>
                    <div className="space-y-2.5">
                      {getInstructions(selectedMethod.slug, parsedAmount, phone, dialCode, requiresOtp).map((step, i) => (
                        <div key={i} className="flex items-start gap-3">
                          <div
                            className="w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-bold text-white flex-shrink-0 mt-0.5"
                            style={{ backgroundColor: selectedMethod.color }}
                          >
                            {i + 1}
                          </div>
                          <p className="text-sm text-foreground/90 leading-relaxed">{step}</p>
                        </div>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>
      </div>}

      {/* ── Fixed bottom CTA (Mobile Money only) ── */}
      {paymentType === "mobile_money" && (
        <div className="fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-md px-4 pb-6 pt-3 bg-background/95 backdrop-blur-md border-t border-card-border/30 space-y-2 z-30">
          <motion.button
            onClick={handleConfirm}
            disabled={!canConfirm}
            whileTap={canConfirm ? { scale: 0.97 } : {}}
            className="w-full h-13 rounded-2xl text-white font-bold text-sm flex items-center justify-center gap-2 transition-all relative overflow-hidden"
            style={{
              background: canConfirm
                ? "linear-gradient(135deg, #10B981, #059669)"
                : undefined,
              backgroundColor: canConfirm ? undefined : "rgb(63,63,70)",
              opacity: canConfirm ? 1 : 0.45,
              height: 52,
            }}
          >
            {canConfirm && (
              <div className="absolute inset-0 bg-white/10 opacity-0 hover:opacity-100 transition-opacity" />
            )}
            {confirming ? (
              <><Loader2 className="w-5 h-5 animate-spin" /> Vérification…</>
            ) : (
              <><CheckCircle2 className="w-5 h-5" /> Confirmer le dépôt {parsedAmount > 0 && amountValid ? `· ${isFxCurrency ? `${parsedAmount.toLocaleString("fr-FR")} ${currencyCode}` : formatFCFA(totalAmount)}` : ""}</>
            )}
          </motion.button>

          <button
            onClick={goBack}
            className="w-full h-10 rounded-2xl bg-transparent border border-card-border text-muted-foreground font-semibold text-sm transition-colors hover:bg-secondary text-xs"
          >
            Annuler
          </button>

          <p className="text-center text-[10px] text-muted-foreground/50 flex items-center justify-center gap-1">
            <Shield className="w-3 h-3" /> Transaction sécurisée · SSL 256-bit
          </p>
        </div>
      )}
    </div>
  );
}
