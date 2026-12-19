import { useCallback, useEffect, useRef, useState } from "react";

type TurnstileStatus = "loading" | "ready" | "expired" | "error" | "unavailable";
type TurnstileErrorStage = "configuration" | "script" | "challenge";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: string | HTMLElement,
        options: {
          sitekey: string;
          action: string;
          callback?: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: (errorCode?: string) => void;
          theme?: "light" | "dark" | "auto";
          size?: "normal" | "compact";
          appearance?: "always" | "execute" | "interaction-only";
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
    onTurnstileLoad?: () => void;
  }
}

interface TurnstileWidgetProps {
  action: string;
  refreshKey: number;
  status: TurnstileStatus;
  size?: "normal" | "compact";
  theme?: "light" | "dark" | "auto";
  onSuccess: (token: string) => void;
  onExpire: () => void;
  onError: () => void;
  onStatusChange: (status: TurnstileStatus) => void;
  onRetry: () => void;
  className?: string;
}

let scriptPromise: Promise<void> | null = null;
let cachedSiteKey: string | null = null;

async function getSiteKey(): Promise<string | null> {
  if (cachedSiteKey) return cachedSiteKey;
  const response = await fetch("/api/config", { credentials: "include" });
  if (!response.ok) throw new Error("Could not load Turnstile configuration");
  const data = await response.json() as { turnstileSiteKey?: unknown };
  if (typeof data.turnstileSiteKey !== "string" || !data.turnstileSiteKey.trim()) return null;
  cachedSiteKey = data.turnstileSiteKey.trim();
  return cachedSiteKey;
}

function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<void>((resolve, reject) => {
    window.onTurnstileLoad = () => {
      scriptPromise = null;
      resolve();
    };

    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.turnstile = "true";
    script.onerror = () => {
      scriptPromise = null;
      script.remove();
      reject(new Error("Could not load Cloudflare Turnstile"));
    };
    document.head.appendChild(script);
  });

  return scriptPromise;
}

export function TurnstileWidget({
  action,
  refreshKey,
  status,
  size = "normal",
  theme = "light",
  onSuccess,
  onExpire,
  onError,
  onStatusChange,
  onRetry,
  className = "flex w-full flex-col items-center gap-2",
}: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const callbacksRef = useRef({ onSuccess, onExpire, onError, onStatusChange });
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [scriptReady, setScriptReady] = useState(Boolean(typeof window !== "undefined" && window.turnstile));
  const [widgetErrorCode, setWidgetErrorCode] = useState<string | null>(null);
  const [errorStage, setErrorStage] = useState<TurnstileErrorStage | null>(null);

  useEffect(() => {
    callbacksRef.current = { onSuccess, onExpire, onError, onStatusChange };
  }, [onSuccess, onExpire, onError, onStatusChange]);

  useEffect(() => {
    let cancelled = false;
    setWidgetErrorCode(null);
    setErrorStage(null);
    callbacksRef.current.onStatusChange("loading");

    void getSiteKey()
      .then(async (key) => {
        if (cancelled) return;
        if (!key) {
          callbacksRef.current.onStatusChange("unavailable");
          return;
        }
        setSiteKey(key);
        try {
          await loadTurnstileScript();
        } catch {
          if (!cancelled) {
            setErrorStage("script");
            callbacksRef.current.onStatusChange("error");
          }
          return;
        }
        if (!cancelled) setScriptReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setErrorStage("configuration");
          callbacksRef.current.onStatusChange("error");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  useEffect(() => {
    if (!scriptReady || !siteKey || !containerRef.current || !window.turnstile) return;

    callbacksRef.current.onStatusChange("loading");
    const widgetId = window.turnstile.render(containerRef.current, {
      sitekey: siteKey,
      action,
      callback: token => callbacksRef.current.onSuccess(token),
      "expired-callback": () => callbacksRef.current.onExpire(),
      "error-callback": (errorCode) => {
        setErrorStage("challenge");
        setWidgetErrorCode(errorCode ?? null);
        callbacksRef.current.onError();
      },
      theme,
      size,
    });

    return () => {
      window.turnstile?.remove(widgetId);
    };
  }, [action, refreshKey, scriptReady, siteKey, size, theme]);

  const message = status === "error" && widgetErrorCode === "110200"
    ? "Ce domaine n’est pas autorisé dans Cloudflare Turnstile. Autorisez l’hôte du site puis réessayez."
    : status === "error" && ["110100", "110110"].includes(widgetErrorCode ?? "")
      ? "La clé publique Turnstile est invalide ou introuvable. Vérifiez-la dans Cloudflare."
      : status === "error" && errorStage === "configuration"
        ? "Le serveur ne fournit pas la configuration de sécurité. Réessayez plus tard."
        : status === "error" && errorStage === "script"
          ? "Impossible de joindre le service Cloudflare Turnstile. Vérifiez votre connexion puis réessayez."
      : status === "unavailable"
        ? "La protection anti-robot n’est pas configurée. Réessayez plus tard."
        : status === "error"
          ? "La vérification anti-robot a échoué. Relancez-la pour continuer."
          : status === "expired"
            ? "La vérification a expiré. Relancez-la pour continuer."
            : status === "loading"
              ? "Chargement de la vérification anti-robot…"
              : null;

  return (
    <div className={className} aria-live="polite" data-testid="turnstile-widget">
      <div ref={containerRef} />
      {message && (
        <div className={`flex items-center justify-between gap-3 text-xs ${status === "loading" ? "text-muted-foreground" : "text-amber-300"}`}>
          <span role={status === "loading" ? "status" : "alert"}>{message}</span>
          {status !== "loading" && (
            <button type="button" onClick={onRetry} className="shrink-0 underline underline-offset-2">
              Réessayer
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function useTurnstileToken() {
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<TurnstileStatus>("loading");
  const [refreshKey, setRefreshKey] = useState(0);

  const handleSuccess = useCallback((nextToken: string) => {
    setToken(nextToken);
    setStatus("ready");
  }, []);

  const handleExpire = useCallback(() => {
    setToken("");
    setStatus("expired");
  }, []);

  const handleError = useCallback(() => {
    setToken("");
    setStatus("error");
  }, []);

  const handleStatusChange = useCallback((nextStatus: TurnstileStatus) => {
    if (nextStatus !== "ready") setToken("");
    setStatus(nextStatus);
  }, []);

  const refresh = useCallback(() => {
    setToken("");
    setStatus("loading");
    setRefreshKey(key => key + 1);
  }, []);

  return {
    token,
    status,
    refreshKey,
    refresh,
    handleSuccess,
    handleExpire,
    handleError,
    handleStatusChange,
  };
}
