import type { RequestHandler } from "express";

const MAX_INPUT_DEPTH = 24;
const MAX_INPUT_NODES = 20_000;
const MAX_OBJECT_KEYS = 5_000;
const MAX_ARRAY_ITEMS = 10_000;
const MAX_KEY_LENGTH = 128;
const MAX_BODY_STRING_LENGTH = 10_000_000;
const MAX_QUERY_STRING_LENGTH = 4_096;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function getInputShapeError(
  value: unknown,
  maxStringLength = MAX_BODY_STRING_LENGTH,
): string | null {
  let visited = 0;

  const inspect = (current: unknown, depth: number): string | null => {
    visited += 1;
    if (visited > MAX_INPUT_NODES) return "too_many_values";
    if (depth > MAX_INPUT_DEPTH) return "too_deep";

    if (current === null || typeof current === "boolean") return null;
    if (typeof current === "string") {
      return current.length <= maxStringLength && !current.includes("\0")
        ? null
        : "invalid_string";
    }
    if (typeof current === "number") {
      return Number.isFinite(current) ? null : "invalid_number";
    }
    if (Buffer.isBuffer(current)) {
      return current.length <= MAX_BODY_STRING_LENGTH ? null : "too_large";
    }
    if (Array.isArray(current)) {
      if (current.length > MAX_ARRAY_ITEMS) return "too_many_items";
      for (const item of current) {
        const error = inspect(item, depth + 1);
        if (error) return error;
      }
      return null;
    }
    if (typeof current !== "object") return "unsupported_value";

    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      return "unsupported_object";
    }

    const entries = Object.entries(current);
    if (entries.length > MAX_OBJECT_KEYS) return "too_many_keys";
    for (const [key, item] of entries) {
      if (
        key.length === 0
        || key.length > MAX_KEY_LENGTH
        || key.includes("\0")
        || FORBIDDEN_KEYS.has(key)
      ) {
        return "invalid_key";
      }
      const error = inspect(item, depth + 1);
      if (error) return error;
    }
    return null;
  };

  return inspect(value, 0);
}

export const validateApiInputShape: RequestHandler = (req, res, next) => {
  if (req.originalUrl.length > 8_192) {
    res.status(400).json({ error: "Paramètres de requête invalides." });
    return;
  }

  const hasInvalidPathSegment = req.path.split("/").some((segment) => {
    try {
      const decoded = decodeURIComponent(segment);
      return decoded.length > 512 || decoded.includes("\0");
    } catch {
      return true;
    }
  });
  if (hasInvalidPathSegment) {
    res.status(400).json({ error: "Chemin de requête invalide." });
    return;
  }

  const queryError = getInputShapeError(req.query, MAX_QUERY_STRING_LENGTH);
  if (queryError) {
    res.status(400).json({ error: "Paramètres de requête invalides." });
    return;
  }

  const body = req.body as unknown;
  if (body !== undefined && (body === null || typeof body !== "object")) {
    res.status(400).json({ error: "Corps de requête invalide." });
    return;
  }

  if (body !== undefined && !Buffer.isBuffer(body) && !Array.isArray(body)) {
    const prototype = Object.getPrototypeOf(body);
    if (prototype !== Object.prototype && prototype !== null) {
      res.status(400).json({ error: "Corps de requête invalide." });
      return;
    }
  }

  if (body !== undefined) {
    const bodyError = getInputShapeError(body);
    if (bodyError) {
      res.status(400).json({ error: "Corps de requête invalide." });
      return;
    }
  }

  next();
};
