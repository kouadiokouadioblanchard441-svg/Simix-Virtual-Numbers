import { SeoMeta } from "@/components/seo/SeoMeta";
import { useState, useMemo, useEffect } from "react";
import { Link, useLocation } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { useLogin, getGetMeQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useToast } from "@/hooks/use-toast";
import { FaGoogle, FaApple, FaFacebook } from "react-icons/fa";
import { Phone, User, Eye, EyeOff, Search, ChevronLeft, Shield } from "lucide-react";
import { motion } from "framer-motion";
import { SimixLogo } from "@/components/simix-logo";
import { TurnstileWidget, useTurnstileToken } from "@/components/turnstile/TurnstileWidget";
import { GoogleTurnstileAuthButton } from "@/components/turnstile/GoogleTurnstileAuthButton";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

const formSchema = z.object({
  identifier: z.string().min(3, "L'identifiant est requis"),
  password: z.string().min(6, "Le mot de passe est requis"),
});

const ALL_COUNTRIES = [
  { code: "ci", dial: "+225", label: "Côte d'Ivoire" },
  { code: "sn", dial: "+221", label: "Sénégal" },
  { code: "ml", dial: "+223", label: "Mali" },
  { code: "bf", dial: "+226", label: "Burkina Faso" },
  { code: "gn", dial: "+224", label: "Guinée" },
  { code: "tg", dial: "+228", label: "Togo" },
  { code: "bj", dial: "+229", label: "Bénin" },
  { code: "ne", dial: "+227", label: "Niger" },
  { code: "cm", dial: "+237", label: "Cameroun" },
  { code: "ng", dial: "+234", label: "Nigéria" },
  { code: "gh", dial: "+233", label: "Ghana" },
  { code: "ke", dial: "+254", label: "Kenya" },
  { code: "tz", dial: "+255", label: "Tanzanie" },
  { code: "ug", dial: "+256", label: "Ouganda" },
  { code: "rw", dial: "+250", label: "Rwanda" },
  { code: "ss", dial: "+211", label: "Soudan du Sud" },
  { code: "et", dial: "+251", label: "Éthiopie" },
  { code: "so", dial: "+252", label: "Somalie" },
  { code: "dj", dial: "+253", label: "Djibouti" },
  { code: "er", dial: "+291", label: "Érythrée" },
  { code: "za", dial: "+27", label: "Afrique du Sud" },
  { code: "mz", dial: "+258", label: "Mozambique" },
  { code: "zm", dial: "+260", label: "Zambie" },
  { code: "zw", dial: "+263", label: "Zimbabwe" },
  { code: "mw", dial: "+265", label: "Malawi" },
  { code: "bw", dial: "+267", label: "Botswana" },
  { code: "na", dial: "+264", label: "Namibie" },
  { code: "sz", dial: "+268", label: "Eswatini" },
  { code: "ls", dial: "+266", label: "Lesotho" },
  { code: "mg", dial: "+261", label: "Madagascar" },
  { code: "mu", dial: "+230", label: "Maurice" },
  { code: "sc", dial: "+248", label: "Seychelles" },
  { code: "km", dial: "+269", label: "Comores" },
  { code: "ga", dial: "+241", label: "Gabon" },
  { code: "gq", dial: "+240", label: "Guinée Équatoriale" },
  { code: "st", dial: "+239", label: "Sao Tomé-et-Príncipe" },
  { code: "cf", dial: "+236", label: "Centrafrique" },
  { code: "td", dial: "+235", label: "Tchad" },
  { code: "cg", dial: "+242", label: "Congo" },
  { code: "cd", dial: "+243", label: "Congo RDC" },
  { code: "ao", dial: "+244", label: "Angola" },
  { code: "gw", dial: "+245", label: "Guinée-Bissau" },
  { code: "cv", dial: "+238", label: "Cap-Vert" },
  { code: "gm", dial: "+220", label: "Gambie" },
  { code: "sl", dial: "+232", label: "Sierra Leone" },
  { code: "lr", dial: "+231", label: "Liberia" },
  { code: "bi", dial: "+257", label: "Burundi" },
];

function FlagImg({ code }: { code: string }) {
  const [err, setErr] = useState(false);
  if (err) return <span className="text-sm w-5 inline-block text-center">{code.toUpperCase()}</span>;
  return (
    <img
      src={`https://flagcdn.com/20x15/${code.toLowerCase()}.png`}
      srcSet={`https://flagcdn.com/40x30/${code.toLowerCase()}.png 2x`}
      alt={code}
      onError={() => setErr(true)}
      className="w-5 h-3.5 object-cover rounded-sm flex-shrink-0"
    />
  );
}

const GOOGLE_ERROR_MESSAGES: Record<string, { title: string; description: string }> = {
  google_not_configured:    { title: "Google non activé",        description: "L'authentification Google n'est pas encore configurée. Utilisez l'inscription classique." },
  google_denied:            { title: "Connexion annulée",         description: "Vous avez annulé la connexion avec Google." },
  google_session_expired:   { title: "Session expirée",           description: "Votre session a expiré. Veuillez réessayer la connexion Google." },
  invalid_state:            { title: "Erreur de sécurité",        description: "Une erreur de validation s'est produite. Réessayez depuis un onglet normal." },
  google_token_exchange_failed: { title: "Échec Google",         description: "La connexion Google a échoué. Vérifiez la configuration OAuth dans Google Console." },
  google_no_token:          { title: "Token invalide",            description: "Impossible de vérifier votre identité Google. Réessayez." },
  google_invalid_token:     { title: "Token invalide",            description: "Impossible de vérifier votre identité Google. Réessayez." },
  google_no_email:          { title: "Email manquant",            description: "Google n'a pas fourni votre adresse email. Vérifiez vos paramètres Google." },
  google_auth_failed:       { title: "Échec d'authentification",  description: "La connexion avec Google a échoué. Réessayez ou utilisez l'inscription classique." },
  account_blocked:          { title: "Compte suspendu",           description: "Votre compte a été suspendu. Contactez le support pour plus d'informations." },
  missing_code:             { title: "Erreur OAuth",              description: "Code d'autorisation manquant. Veuillez réessayer." },
};

export default function Login() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const loginMutation = useLogin();
  const [method, setMethod] = useState<"phone" | "username">("phone");
  const turnstile = useTurnstileToken();
  const [twoFactorChallenge, setTwoFactorChallenge] = useState<{
    challengeId: string;
    maskedEmail: string;
  } | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [twoFactorPending, setTwoFactorPending] = useState(false);

  /* Read ?error= param from URL after Google OAuth redirect */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const errorCode = params.get("error");
    if (errorCode) {
      const msg = GOOGLE_ERROR_MESSAGES[errorCode] ?? {
        title: "Erreur de connexion",
        description: "Une erreur s'est produite lors de la connexion. Veuillez réessayer.",
      };
      toast({ title: msg.title, description: msg.description, variant: "destructive" });
      /* Remove ?error= from URL without reloading the page */
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);
  const [showPassword, setShowPassword] = useState(false);
  const [selectedCountryCode, setSelectedCountryCode] = useState("ci");
  const [showCountryPicker, setShowCountryPicker] = useState(false);
  const [countrySearch, setCountrySearch] = useState("");

  const selectedCountry = ALL_COUNTRIES.find(c => c.code === selectedCountryCode) ?? ALL_COUNTRIES[0];

  const filteredCountries = useMemo(() => {
    if (!countrySearch.trim()) return ALL_COUNTRIES;
    return ALL_COUNTRIES.filter(c =>
      c.label.toLowerCase().includes(countrySearch.toLowerCase()) ||
      c.dial.includes(countrySearch)
    );
  }, [countrySearch]);

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: { identifier: "", password: "" },
  });

  async function onSubmit(values: z.infer<typeof formSchema>) {
    if (!turnstile.token) {
      turnstile.refresh();
      toast({ title: "Vérification requise", description: "Terminez la vérification anti-robot puis réessayez.", variant: "destructive" });
      return;
    }
    try {
      const result = await loginMutation.mutateAsync({
        data: {
          identifier: values.identifier,
          password: values.password,
          method,
          "cf-turnstile-response": turnstile.token,
        } as any
      }) as {
        requiresEmailVerification?: boolean;
        requiresInactivityCheck?: boolean;
        requiresTwoFactor?: boolean;
        challengeId?: string;
        maskedEmail?: string;
      };
      if (result?.requiresTwoFactor && result.challengeId) {
        setTwoFactorChallenge({
          challengeId: result.challengeId,
          maskedEmail: result.maskedEmail ?? "",
        });
        setTwoFactorCode("");
        return;
      }
      queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
      if (result?.requiresEmailVerification || result?.requiresInactivityCheck) {
        setLocation("/verify-email");
      } else {
        setLocation("/dashboard");
      }
    } catch (error: any) {
      toast({
        title: "Connexion refusée",
        description: error?.message || "Numéro de téléphone ou mot de passe incorrect. Vérifiez vos informations et réessayez.",
        variant: "destructive",
      });
    } finally {
      turnstile.refresh();
    }
  }

  async function verifyTwoFactorCode() {
    if (!twoFactorChallenge || twoFactorCode.length !== 6) return;
    if (!turnstile.token) {
      turnstile.refresh();
      toast({ title: "Vérification requise", description: "Terminez la vérification anti-robot puis réessayez.", variant: "destructive" });
      return;
    }
    setTwoFactorPending(true);
    try {
      const response = await fetch(`${BASE}/api/auth/login/2fa/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: twoFactorChallenge.challengeId,
          code: twoFactorCode,
          "cf-turnstile-response": turnstile.token,
        }),
      });
      const result = await response.json().catch(() => ({})) as {
        user?: unknown;
        error?: string;
        requiresInactivityCheck?: boolean;
      };
      if (!response.ok) {
        throw new Error(result.error ?? "Le code n'a pas pu être vérifié.");
      }
      queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
      setLocation(result.requiresInactivityCheck ? "/verify-email" : "/dashboard");
    } catch (error) {
      toast({
        title: "Vérification refusée",
        description: (error as Error).message,
        variant: "destructive",
      });
      setTwoFactorCode("");
    } finally {
      setTwoFactorPending(false);
      turnstile.refresh();
    }
  }

  return (
    <div className="min-h-[100dvh] bg-background flex flex-col px-6 py-6 relative overflow-hidden">
      <SeoMeta
        title="Connexion à votre compte SIMIX"
        description="Connectez-vous à votre compte SIMIX pour gérer vos numéros virtuels, vos SMS et votre portefeuille."
        path="/login"
      />
      <div className="absolute top-0 right-0 w-64 h-64 bg-primary/10 blur-[100px] rounded-full pointer-events-none" />

      <div className="flex items-center justify-between mb-6 z-10">
        <Link href="/" className="w-10 h-10 rounded-xl bg-card border border-card-border flex items-center justify-center text-foreground hover:bg-secondary transition-colors">
          <ChevronLeft className="w-5 h-5" />
        </Link>
        <SimixLogo size={32} />
        <div className="w-10 h-10 rounded-xl border border-primary/30 flex items-center justify-center bg-primary/10">
          <Shield className="w-4 h-4 text-primary" />
        </div>
      </div>

      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="flex-1 flex flex-col max-w-sm w-full mx-auto z-10">
        <div className="mb-8">
          <h1 className="text-2xl font-bold text-white mb-2 tracking-tight">Connexion</h1>
          <p className="text-foreground text-base font-semibold mb-1">Bienvenue de retour</p>
          <p className="text-sm text-muted-foreground">
            {twoFactorChallenge
              ? `Saisissez le code envoyé à ${twoFactorChallenge.maskedEmail}.`
              : "Connectez-vous à votre compte pour continuer."}
          </p>
        </div>

        {twoFactorChallenge ? (
          <div className="space-y-5">
            <div className="space-y-2">
              <label htmlFor="login-two-factor-code" className="text-sm font-medium text-foreground">
                Code de vérification
              </label>
              <Input
                id="login-two-factor-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={twoFactorCode}
                onChange={(event) => setTwoFactorCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                className="h-14 rounded-full bg-zinc-900 border border-zinc-700/60 text-white text-center text-xl tracking-[0.5em]"
                placeholder="••••••"
                aria-describedby="login-two-factor-help"
              />
              <p id="login-two-factor-help" className="text-xs text-muted-foreground">
                Le code expire après 10 minutes. Il n’est jamais affiché dans les alertes Telegram.
              </p>
            </div>
            <TurnstileWidget
              action="login_2fa"
              refreshKey={turnstile.refreshKey}
              status={turnstile.status}
              size="normal"
              theme="light"
              onSuccess={turnstile.handleSuccess}
              onExpire={turnstile.handleExpire}
              onError={turnstile.handleError}
              onStatusChange={turnstile.handleStatusChange}
              onRetry={turnstile.refresh}
              className="flex w-full flex-col items-center gap-2"
            />
            <Button
              type="button"
              onClick={() => void verifyTwoFactorCode()}
              disabled={twoFactorPending || twoFactorCode.length !== 6 || !turnstile.token}
              className="w-full h-14 rounded-2xl text-base font-semibold bg-gradient-to-r from-violet-600 to-indigo-600 hover:opacity-90 text-white shadow-lg shadow-primary/25"
            >
              {twoFactorPending ? "Vérification..." : "Confirmer le code"}
            </Button>
            <button
              type="button"
              onClick={() => {
                setTwoFactorChallenge(null);
                setTwoFactorCode("");
              }}
              className="w-full text-sm text-muted-foreground hover:text-foreground"
            >
              Recommencer la connexion
            </button>
          </div>
        ) : (
          <>
        <div className="flex p-1 bg-card border border-card-border rounded-full mb-8 h-12 items-center">
          <button
            type="button"
            className={`flex-1 h-full flex items-center justify-center gap-2 text-sm font-medium rounded-full transition-all ${method === "phone" ? "bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md" : "text-muted-foreground"}`}
            onClick={() => { setMethod("phone"); form.reset(); }}
          >
            <Phone className="w-4 h-4" /> Téléphone
          </button>
          <button
            type="button"
            className={`flex-1 h-full flex items-center justify-center gap-2 text-sm font-medium rounded-full transition-all ${method === "username" ? "bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md" : "text-muted-foreground"}`}
            onClick={() => { setMethod("username"); form.reset(); }}
          >
            <User className="w-4 h-4" /> Identifiant
          </button>
        </div>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-5">
            <FormField
              control={form.control}
              name="identifier"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-sm font-medium text-foreground">
                    {method === "phone" ? "Numéro de téléphone" : "Nom d'utilisateur ou email"}
                  </FormLabel>
                  <FormControl>
                    {method === "phone" ? (
                      <div className="flex h-14 bg-zinc-900 border border-zinc-700/60 rounded-full overflow-visible focus-within:ring-2 focus-within:ring-primary/50 focus-within:border-primary/60 transition-all duration-200 relative shadow-sm">
                        <button
                          type="button"
                          onClick={() => { setShowCountryPicker(p => !p); setCountrySearch(""); }}
                          className="flex items-center gap-2 px-4 border-r border-zinc-700/60 text-sm font-semibold text-white hover:bg-zinc-800/60 transition-colors shrink-0 rounded-l-full"
                        >
                          <FlagImg code={selectedCountry.code} />
                          <span className="font-mono text-xs tracking-wide">{selectedCountry.dial}</span>
                          <span className="text-zinc-500 text-xs">▾</span>
                        </button>
                        <input
                          {...field}
                          type="tel"
                          autoComplete="tel"
                          className="flex-1 bg-transparent border-none px-4 text-white focus:outline-none placeholder:text-zinc-500 rounded-r-full text-sm"
                          placeholder="07 01 23 45 67"
                        />
                        {showCountryPicker && (
                          <div className="absolute top-full left-0 mt-1 w-72 bg-card border border-card-border rounded-xl shadow-2xl z-50 overflow-hidden">
                            <div className="p-2 border-b border-card-border">
                              <div className="relative">
                                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                                <input
                                  type="text"
                                  value={countrySearch}
                                  onChange={e => setCountrySearch(e.target.value)}
                                  placeholder="Rechercher un pays..."
                                  className="w-full pl-8 pr-3 py-2 text-xs bg-secondary rounded-lg border-none focus:outline-none text-foreground placeholder:text-muted-foreground"
                                  autoFocus
                                />
                              </div>
                            </div>
                            <div className="max-h-56 overflow-y-auto">
                              {filteredCountries.length === 0 ? (
                                <div className="py-6 text-center text-xs text-muted-foreground">Aucun pays trouvé</div>
                              ) : filteredCountries.map(c => (
                                <button
                                  key={c.code}
                                  type="button"
                                  onClick={() => { setSelectedCountryCode(c.code); setShowCountryPicker(false); setCountrySearch(""); }}
                                  className={`w-full flex items-center gap-3 px-4 py-2.5 text-sm text-left hover:bg-secondary transition-colors ${selectedCountryCode === c.code ? "bg-primary/10 text-primary" : "text-foreground"}`}
                                >
                                  <FlagImg code={c.code} />
                                  <span className="flex-1 text-sm">{c.label}</span>
                                  <span className="text-muted-foreground font-mono text-xs">{c.dial}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <Input
                        placeholder="Nom d'utilisateur ou adresse email"
                        autoComplete="username"
                        className="h-14 rounded-full bg-zinc-900 border border-zinc-700/60 text-white placeholder:text-zinc-500 focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:border-primary/60 transition-all duration-200 shadow-sm px-5"
                        {...field}
                      />
                    )}
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="password"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-sm font-medium text-foreground">Mot de passe</FormLabel>
                  <FormControl>
                    <div className="relative h-14">
                      <Input
                        type={showPassword ? "text" : "password"}
                        placeholder="Votre mot de passe"
                        autoComplete="current-password"
                        className="h-full rounded-full bg-zinc-900 border border-zinc-700/60 text-white placeholder:text-zinc-500 focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:border-primary/60 transition-all duration-200 shadow-sm px-5 pr-12"
                        {...field}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-4 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                      >
                        {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                      </button>
                    </div>
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="flex justify-end pt-1 mb-6">
              <Link href="/forgot-password" className="text-sm text-primary font-medium hover:underline">Mot de passe oublié ?</Link>
            </div>

            <TurnstileWidget
              action="login"
              refreshKey={turnstile.refreshKey}
              status={turnstile.status}
              size="normal"
              theme="light"
              onSuccess={turnstile.handleSuccess}
              onExpire={turnstile.handleExpire}
              onError={turnstile.handleError}
              onStatusChange={turnstile.handleStatusChange}
              onRetry={turnstile.refresh}
              className="flex w-full flex-col items-center gap-2"
            />
            <Button type="submit" className="w-full h-14 rounded-2xl text-base font-semibold bg-gradient-to-r from-violet-600 to-indigo-600 hover:opacity-90 text-white shadow-lg shadow-primary/25" disabled={loginMutation.isPending || !turnstile.token}>
              {loginMutation.isPending ? "Connexion en cours..." : "Se connecter"}
            </Button>
          </form>
        </Form>

        <div className="relative my-8">
          <div className="absolute inset-0 flex items-center">
            <span className="w-full border-t border-card-border" />
          </div>
          <div className="relative flex justify-center text-xs tracking-wider font-medium text-muted-foreground uppercase">
            <span className="bg-background px-4">Ou continuer avec</span>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <GoogleTurnstileAuthButton className="w-full h-14 bg-card border border-card-border hover:bg-secondary rounded-xl gap-3 text-sm font-medium text-foreground inline-flex items-center justify-center">
              <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24">
                <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
                <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
                <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
              </svg>
              Continuer avec Google
          </GoogleTurnstileAuthButton>
        </div>
          </>
        )}

        <div className="mt-auto pt-8 text-center text-sm font-medium text-muted-foreground">
          Pas encore de compte ?{" "}
          <Link href="/register" className="text-primary hover:underline font-semibold">Créer un compte</Link>
        </div>
      </motion.div>
    </div>
  );
}
