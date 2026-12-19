import { useEffect, useRef, useState, type ReactNode } from "react";
import { TurnstileWidget, useTurnstileToken } from "./TurnstileWidget";

interface GoogleTurnstileAuthButtonProps {
  children: ReactNode;
  className: string;
}

export function GoogleTurnstileAuthButton({
  children,
  className,
}: GoogleTurnstileAuthButtonProps) {
  const turnstile = useTurnstileToken();
  const [challengeRequested, setChallengeRequested] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const submittedRef = useRef(false);

  useEffect(() => {
    if (!challengeRequested || !turnstile.token || submittedRef.current) return;
    submittedRef.current = true;
    formRef.current?.requestSubmit();
  }, [challengeRequested, turnstile.token]);

  const startGoogleAuth = () => {
    submittedRef.current = false;
    setChallengeRequested(true);
    turnstile.refresh();
  };

  const retryAllowed = turnstile.status === "error"
    || turnstile.status === "expired"
    || turnstile.status === "unavailable";

  return (
    <>
      {challengeRequested && (
        <TurnstileWidget
          action="google_auth"
          refreshKey={turnstile.refreshKey}
          status={turnstile.status}
          onSuccess={turnstile.handleSuccess}
          onExpire={turnstile.handleExpire}
          onError={turnstile.handleError}
          onStatusChange={turnstile.handleStatusChange}
          onRetry={turnstile.refresh}
        />
      )}
      <form ref={formRef} action="/api/auth/google" method="POST" hidden>
        <input type="hidden" name="cf-turnstile-response" value={turnstile.token} />
      </form>
      <button
        type="button"
        className={className}
        onClick={startGoogleAuth}
        disabled={challengeRequested && !retryAllowed}
      >
        {children}
      </button>
    </>
  );
}
