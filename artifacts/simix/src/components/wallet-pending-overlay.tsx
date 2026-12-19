import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { motion } from "framer-motion";
import { Clock, ExternalLink, Loader2, AlertCircle, Copy, CheckCircle2 } from "lucide-react";
import { formatFCFA } from "@/lib/format";
import { neutralizePaymentAggregatorNames } from "@/lib/payment-copy";
import {
  cancelDeposit, CancelError, clearPendingDeposit, confirmFeexpayOtp, fetchDepositStatus, loadPendingDeposit,
  mergeDirectActions, savePendingDeposit, toDirectAction, type DirectAction,
} from "@/lib/clapay-direct";

interface Props {
  depositId: string;
  localAmount: number;
  currencyCode: string;
  methodName: string;
  methodColor: string;
  paymentUrl: string | null; // legacy hosted checkout (already initiated)
  initialAction: DirectAction;
  ambiguous?: boolean; // 502 recovery
  hidden?: boolean;
  onSuccess: () => void;
  onFailed: () => void;
  onCancelled: () => void;
  onHide: () => void;
}

const DELAY_NOTICE_S = 120;

export function WalletPendingOverlay(p: Props) {
  const [dots, setDots] = useState(".");
  const [elapsed, setElapsed] = useState(0);
  const [action, setAction] = useState<DirectAction>(p.initialAction);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copiedBankAccount, setCopiedBankAccount] = useState(false);
  const [bankAccountCopyError, setBankAccountCopyError] = useState(false);
  const [operatorQr, setOperatorQr] = useState<string | null>(null);
  const [otpChallenge, setOtpChallenge] = useState<{
    type: "coris" | "bmo";
    state: "initiating" | "awaiting_otp" | "confirming" | "confirmed" | "uncertain";
    expiresAt: string | null;
    expired: boolean;
  } | null>(null);
  const [customerOtp, setCustomerOtp] = useState("");
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpSubmitting, setOtpSubmitting] = useState(false);
  const [otpBlocked, setOtpBlocked] = useState(false);
  const cbs = useRef(p);
  cbs.current = p;

  useEffect(() => {
    let active = true;
    setOperatorQr(null);
    if (action.operatorPaymentUrl) {
      QRCode.toDataURL(action.operatorPaymentUrl, { width: 220, margin: 2, errorCorrectionLevel: "M" })
        .then(url => { if (active) setOperatorQr(url); })
        .catch(() => { /* The operator link remains available if QR rendering fails. */ });
    }
    return () => { active = false; };
  }, [action.operatorPaymentUrl]);

  useEffect(() => {
    const a = setInterval(() => setDots(d => (d.length >= 3 ? "." : d + ".")), 600);
    const b = setInterval(() => setElapsed(e => e + 1), 1000);
    return () => { clearInterval(a); clearInterval(b); };
  }, []);

  useEffect(() => {
    let stopped = false;
    async function check() {
      try {
        const d = await fetchDepositStatus(p.depositId);
        if (stopped) return true;
        if (d.status === "completed") { clearPendingDeposit(); cbs.current.onSuccess(); return true; }
        if (d.status === "failed" || d.status === "cancelled" || d.status === "expired") {
          clearPendingDeposit(); cbs.current.onFailed(); return true;
        }
        const customerOtpType = d.customerOtpType;
        if (customerOtpType === "coris" || customerOtpType === "bmo") {
          const knownStates = ["initiating", "awaiting_otp", "confirming", "confirmed", "uncertain"] as const;
          const state = knownStates.includes(d.customerOtpState as typeof knownStates[number])
            ? d.customerOtpState as typeof knownStates[number]
            : d.requiresCustomerOtp === true ? "awaiting_otp" : "uncertain";
          const nextChallenge: NonNullable<typeof otpChallenge> = {
            type: customerOtpType === "coris" ? "coris" : "bmo",
            state,
            expiresAt: typeof d.customerOtpExpiresAt === "string" ? d.customerOtpExpiresAt : null,
            expired: d.customerOtpExpired === true,
          };
          setOtpChallenge(nextChallenge);
          setOtpBlocked(state !== "awaiting_otp" || nextChallenge.expired);
        } else if (d.requiresCustomerOtp === false) {
          setOtpChallenge(null);
          setOtpBlocked(false);
        }
        const next = toDirectAction(d);
        if (next.operatorPaymentUrl || next.paymentOtp || next.message) {
          setAction(prev => {
            const merged = mergeDirectActions(prev, next);
            const stored = loadPendingDeposit();
            if (stored && stored.depositId === p.depositId) {
              savePendingDeposit({
                ...stored,
                message: merged.message,
              });
            }
            return merged;
          });
        }
      } catch { /* transient: keep polling */ }
      return false;
    }
    (async () => {
      if (await check()) return;
      while (!stopped) {
        await new Promise(r => setTimeout(r, 4000));
        if (stopped) break;
        if (await check()) return;
      }
    })();
    return () => { stopped = true; };
  }, [p.depositId]);

  async function handleCancel() {
    setCancelling(true);
    setCancelError(null);
    try {
      const outcome = await cancelDeposit(p.depositId);
      clearPendingDeposit();
      if (outcome === "completed") p.onSuccess();
      else p.onCancelled();
    } catch (e) {
      const ce = e as CancelError;
      if (ce.completed) { clearPendingDeposit(); p.onSuccess(); return; }
      // Race check: payment may have completed meanwhile
      try {
        const d = await fetchDepositStatus(p.depositId);
        if (d.status === "completed") { clearPendingDeposit(); p.onSuccess(); return; }
      } catch { /* ignore */ }
      setCancelError(neutralizePaymentAggregatorNames(ce.message || "Annulation impossible. Le paiement reste en attente."));
    } finally {
      setCancelling(false);
    }
  }

  async function handleConfirmCustomerOtp() {
    const otp = customerOtp.trim();
    if (!otpChallenge || otpChallenge.state !== "awaiting_otp" || !/^\d{4,10}$/.test(otp) || otpSubmitting || otpBlocked) return;
    setOtpSubmitting(true);
    setOtpError(null);
    setCustomerOtp("");
    try {
      const result = await confirmFeexpayOtp(p.depositId, otp);
      if (result.status === "completed") {
        clearPendingDeposit();
        p.onSuccess();
        return;
      }
      if (result.status === "failed" || result.status === "cancelled" || result.status === "expired") {
        clearPendingDeposit();
        p.onFailed();
        return;
      }
      setOtpBlocked(true);
      if (typeof result.message === "string") {
        setAction(previous => ({ ...previous, message: result.message as string }));
      }
    } catch (error) {
      const status = (error as Error & { status?: number }).status;
      setOtpError(neutralizePaymentAggregatorNames((error as Error).message || "Impossible de confirmer le code."));
      if (status === 502 || status === 409 || status === 410) setOtpBlocked(true);
    } finally {
      setOtpSubmitting(false);
    }
  }

  async function copyOtp() {
    if (!action.paymentOtp) return;
    try { await navigator.clipboard.writeText(action.paymentOtp); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* ignore */ }
  }

  async function copyBankAccount() {
    if (!action.bankTransfer || Date.parse(action.bankTransfer.expiresAt) <= Date.now()) return;
    setBankAccountCopyError(false);
    try {
      await navigator.clipboard.writeText(action.bankTransfer.accountNumber);
      setCopiedBankAccount(true);
      setTimeout(() => setCopiedBankAccount(false), 1500);
    } catch {
      setBankAccountCopyError(true);
    }
  }

  const amountStr = p.currencyCode === "XOF" || p.currencyCode === "XAF"
    ? formatFCFA(p.localAmount)
    : `${p.localAmount.toLocaleString("fr-FR")} ${p.currencyCode}`;
  const otpExpiryTime = otpChallenge?.expiresAt ? Date.parse(otpChallenge.expiresAt) : null;
  const otpSecondsRemaining = otpExpiryTime === null ? null : Math.max(0, Math.ceil((otpExpiryTime - Date.now()) / 1000));
  const otpExpired = otpChallenge?.expired === true || otpSecondsRemaining === 0;
  const canCancel = p.depositId.startsWith("clapay:") || (
    p.depositId.startsWith("feexpay:") &&
    !!otpChallenge &&
    (otpChallenge.type === "bmo"
      ? ["awaiting_otp", "confirmed", "uncertain"].includes(otpChallenge.state)
      : otpChallenge.state === "awaiting_otp")
  );
  const activeBankTransfer = action.bankTransfer &&
    Date.parse(action.bankTransfer.expiresAt) > Date.now()
    ? action.bankTransfer
    : null;
  const bankTransferExpired = !!action.bankTransfer && !activeBankTransfer;
  const isBankTransfer = !!action.bankTransfer || p.methodName.toLowerCase().includes("virement bancaire");
  const isHostedPayment = p.methodName.toLowerCase().includes("carte bancaire")
    || p.methodName.toLowerCase().includes("pay with bank");
  const minutes = Math.floor(elapsed / 60);
  const timeStr = minutes > 0 ? `${minutes}m ${elapsed % 60}s` : `${elapsed}s`;
  const legacyUrl = p.paymentUrl;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="fixed inset-0 z-50 overflow-y-auto"
      style={{ background: "rgba(0,0,0,0.95)", display: p.hidden ? "none" : undefined }}
      data-testid="overlay-pending-deposit"
    >
      <div className="min-h-full flex items-center justify-center px-6 py-8">
        <div className="text-center w-full max-w-xs">
          <div className="relative w-20 h-20 mx-auto mb-5">
            <div className="w-20 h-20 rounded-full border-4 flex items-center justify-center"
              style={{ borderColor: `${p.methodColor}40`, backgroundColor: `${p.methodColor}15` }}>
              <Clock className="w-8 h-8" style={{ color: p.methodColor }} />
            </div>
            <motion.div className="absolute inset-0 rounded-full border-4 border-transparent"
              style={{ borderTopColor: p.methodColor }}
              animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1.2, ease: "linear" }} />
          </div>

          <p className="text-xl font-black text-white mb-2" data-testid="text-pending-title">En attente de validation{dots}</p>
          <p className="text-sm text-muted-foreground">
            Paiement de <span className="font-bold text-white">{amountStr}</span>
          </p>
          <p className="text-sm font-medium mt-1" style={{ color: p.methodColor }}>{p.methodName}</p>
          <p className="text-xs text-muted-foreground/50 mt-2">Temps écoulé : {timeStr}</p>

          {p.ambiguous && (
            <div className="mt-4 p-3 bg-amber-500/10 border border-amber-500/30 rounded-2xl text-left text-xs text-amber-300" data-testid="text-pending-ambiguous">
              L'initiation du paiement n'a pas pu être confirmée. Une demande peut avoir été envoyée : vérifiez votre téléphone, votre solde sera crédité automatiquement si elle aboutit.
            </div>
          )}

          {action.message && !action.bankTransfer && (
            <div className="mt-4 p-3 bg-white/5 border border-white/10 rounded-2xl text-left" data-testid="text-pending-message">
              <p className="text-sm text-white/90 whitespace-pre-line break-words">{neutralizePaymentAggregatorNames(action.message)}</p>
            </div>
          )}

          {bankTransferExpired && (
            <div className="mt-4 p-3 bg-amber-500/10 border border-amber-400/25 rounded-2xl text-left" data-testid="text-feexpay-ng-account-expired">
              <p className="text-sm text-amber-100">Les coordonnées temporaires ont expiré. Ne faites pas de virement sur cet ancien compte.</p>
            </div>
          )}

          {activeBankTransfer && (
            <div className="mt-4 p-4 bg-white/5 border border-emerald-400/25 rounded-2xl text-left space-y-3" data-testid="panel-feexpay-ng-bank-transfer">
              <p className="text-sm font-bold text-white">Coordonnées du virement</p>
              <div>
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Banque</p>
                <p className="text-sm text-white">{activeBankTransfer.bankName}</p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Titulaire</p>
                <p className="text-sm text-white">{activeBankTransfer.accountName}</p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Numéro de compte</p>
                <p className="font-mono text-lg font-bold tracking-wide text-white select-all" data-testid="text-feexpay-ng-account">
                  {activeBankTransfer.accountNumber}
                </p>
                <button type="button" onClick={copyBankAccount} data-testid="button-copy-feexpay-ng-account"
                  className="mt-1 inline-flex items-center gap-1.5 text-xs text-emerald-200 hover:text-white">
                  {copiedBankAccount ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedBankAccount ? "Numéro copié" : "Copier le numéro"}
                </button>
                {bankAccountCopyError && (
                  <p className="mt-1 text-xs text-rose-300" role="alert">Copie impossible. Sélectionnez le numéro manuellement.</p>
                )}
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Montant exact</p>
                <p className="text-sm font-bold text-white">
                  {activeBankTransfer.amountExpected.toLocaleString("en-NG")} NGN
                </p>
              </div>
              <div>
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">Expiration (heure du Nigeria)</p>
                <p className="text-sm text-white">
                  {new Date(activeBankTransfer.expiresAt).toLocaleString("fr-FR", {
                    dateStyle: "short",
                    timeStyle: "short",
                    timeZone: "Africa/Lagos",
                  })}
                </p>
              </div>
              <p className="text-xs text-emerald-100/80">
                Le solde sera crédité après confirmation du virement.
              </p>
            </div>
          )}

          {otpChallenge && (
            <div className="mt-4 p-4 bg-white/5 border border-white/10 rounded-2xl text-left" data-testid="panel-feexpay-otp">
              <p className="text-sm font-bold text-white">
                {otpChallenge.type === "bmo" ? "Code SMS B-MO" : "Code SMS Coris"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {otpChallenge.state === "awaiting_otp"
                  ? "Saisissez le code reçu par SMS, jamais votre code PIN Mobile Money."
                  : otpChallenge.state === "initiating"
                    ? "Le code de confirmation est en cours de préparation."
                    : "Le code a été transmis; attendez la vérification sans le renvoyer."}
              </p>
              {otpSecondsRemaining !== null && (
                <p className={`mt-2 text-xs font-semibold ${otpExpired ? "text-rose-300" : "text-amber-200"}`} data-testid="text-feexpay-otp-expiry">
                  {otpExpired ? "Le code a expiré. Annulez puis recommencez." : `Code valable encore ${otpSecondsRemaining}s.`}
                </p>
              )}
              {otpChallenge.state === "awaiting_otp" ? (
                <>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={customerOtp}
                    onChange={event => setCustomerOtp(event.target.value.replace(/\D/g, "").slice(0, 10))}
                    disabled={otpBlocked || otpExpired || otpSubmitting}
                    aria-label="Code OTP reçu par SMS"
                    data-testid="input-feexpay-customer-otp"
                    className="mt-3 w-full rounded-xl bg-black/30 border border-white/15 px-3 py-3 text-center text-lg font-mono tracking-[0.25em] text-white outline-none focus:border-violet-400 disabled:opacity-50"
                    placeholder="Code reçu par SMS"
                  />
                  {otpError && (
                    <p className="mt-2 text-xs text-rose-300" role="alert" data-testid="text-feexpay-otp-error">{otpError}</p>
                  )}
                  <button
                    type="button"
                    onClick={handleConfirmCustomerOtp}
                    disabled={!/^\d{4,10}$/.test(customerOtp.trim()) || otpBlocked || otpExpired || otpSubmitting}
                    data-testid="button-confirm-feexpay-otp"
                    className="mt-3 w-full py-3 rounded-xl font-bold text-sm text-white bg-violet-600 disabled:opacity-40 flex items-center justify-center gap-2"
                  >
                    {otpSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                    Confirmer le code
                  </button>
                </>
              ) : (
                <p className="mt-3 text-xs text-amber-200" data-testid="text-feexpay-otp-verifying">
                  Vérification en cours. Ne relancez pas le paiement.
                </p>
              )}
            </div>
          )}

          {action.paymentOtp && (
            <div className="mt-4 p-4 bg-white/5 border rounded-2xl" style={{ borderColor: `${p.methodColor}60` }}>
              <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide mb-2">Code d'achat à saisir</p>
              <p className="text-2xl font-black text-white tracking-widest font-mono break-all select-all" data-testid="text-payment-otp">{action.paymentOtp}</p>
              <button type="button" onClick={copyOtp} data-testid="button-copy-otp"
                className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-white">
                {copied ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? "Copié" : "Copier"}
              </button>
            </div>
          )}

          {action.operatorPaymentUrl && (
            <>
            {operatorQr && (
              <div className="mt-4">
                <img src={operatorQr} alt={`QR code du paiement ${p.methodName}`} width={220} height={220}
                  data-testid="image-operator-qr" className="mx-auto rounded-xl" />
                <p className="mt-2 text-xs text-muted-foreground">Scannez avec votre téléphone ou ouvrez l'application ci-dessous.</p>
              </div>
            )}
            <a href={action.operatorPaymentUrl} target="_blank" rel="noopener noreferrer"
              data-testid="link-operator-payment"
              className="mt-4 flex items-center justify-center gap-2 w-full py-3 rounded-2xl font-bold text-white text-sm hover:opacity-90"
              style={{ backgroundColor: p.methodColor }}>
              <ExternalLink className="w-4 h-4" /> Ouvrir {p.methodName} pour payer
            </a>
            <p className="mt-2 text-xs text-muted-foreground break-all select-all" data-testid="text-operator-payment-url">
              {action.operatorPaymentUrl}
            </p>
            </>
          )}

          {legacyUrl && (
            <a href={legacyUrl} data-testid="link-legacy-checkout"
              className="mt-4 flex items-center justify-center gap-2 w-full py-3 rounded-2xl font-bold text-white text-sm hover:opacity-90"
              style={{ backgroundColor: p.methodColor }}>
              Ouvrir la page de paiement
            </a>
          )}

          <div className="mt-4 p-3 bg-white/5 border border-white/10 rounded-2xl text-left">
            <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide mb-1.5">Pendant ce temps</p>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {isBankTransfer ? (
                <>
                  <li>• Effectuez le virement avec le montant exact avant l'expiration du compte</li>
                  <li>• Le solde sera crédité après confirmation bancaire</li>
                </>
              ) : isHostedPayment ? (
                <>
                  <li>• Terminez le paiement sur la page sécurisée du prestataire</li>
                  <li>• Le solde sera crédité après confirmation du paiement</li>
                </>
              ) : (
                <>
                  <li>• Validez la demande sur votre téléphone</li>
                  <li>• Votre solde sera crédité automatiquement</li>
                </>
              )}
              <li>• Fermer cette fenêtre n'annule pas le paiement</li>
            </ul>
          </div>

          {elapsed >= DELAY_NOTICE_S && (
            <p className="mt-3 text-xs text-amber-300" data-testid="text-pending-delayed">
              {isBankTransfer
                ? "Toujours en attente de la confirmation du virement. Ce n'est pas un échec : le traitement peut prendre quelques minutes."
                : isHostedPayment
                  ? "Toujours en attente de la confirmation du paiement. Ce n'est pas un échec : le prestataire peut prendre quelques minutes."
                  : "Toujours en attente de la confirmation de l'opérateur. Ce n'est pas un échec : la confirmation peut prendre quelques minutes."}
            </p>
          )}

          {canCancel && cancelError && (
            <div className="mt-3 flex items-start gap-2 p-3 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-left text-xs text-rose-300" data-testid="text-cancel-error">
              <AlertCircle className="w-4 h-4 flex-shrink-0" /> <span className="break-words">{cancelError}</span>
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2">
            {canCancel && (
              <button type="button" onClick={handleCancel} disabled={cancelling} data-testid="button-cancel-deposit"
                className="w-full py-2.5 rounded-2xl border border-rose-500/40 text-rose-300 text-xs font-semibold disabled:opacity-50 flex items-center justify-center gap-2">
                {cancelling && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Annuler ce paiement
              </button>
            )}
            <button type="button" onClick={p.onHide} data-testid="button-hide-pending"
              className="text-xs text-muted-foreground/70 underline underline-offset-2 py-1">
              Masquer (le paiement reste en attente)
            </button>
          </div>
        </div>
      </div>
    </motion.div>
  );
}
