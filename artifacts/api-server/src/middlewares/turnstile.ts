import type { Request, Response, NextFunction } from "express";
import { verifyTurnstileToken, type TurnstileResult } from "../lib/turnstile";

function readTurnstileToken(req: Request): string | undefined {
  const bodyToken = req.body?.["cf-turnstile-response"];
  if (typeof bodyToken === "string") return bodyToken;
  const headerToken = req.headers["x-turnstile-token"];
  return typeof headerToken === "string" ? headerToken : undefined;
}

export function respondWithTurnstileFailure(res: Response, result: TurnstileResult): void {
  if (result.failure === "not_configured" || result.failure === "unavailable") {
    res.setHeader("Retry-After", "5");
    res.status(503).json({
      error: "La vérification anti-robot est momentanément indisponible. Réessayez dans quelques instants.",
      code: "TURNSTILE_UNAVAILABLE",
    });
    return;
  }

  res.status(403).json({
    error: "La vérification anti-robot a échoué ou a expiré. Veuillez réessayer.",
    code: "TURNSTILE_FAILED",
  });
}

export function requireTurnstile(action: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const result = await verifyTurnstileToken(
      readTurnstileToken(req),
      req.ip ?? undefined,
      action,
    );

    if (!result.success) {
      respondWithTurnstileFailure(res, result);
      return;
    }

    next();
  };
}
