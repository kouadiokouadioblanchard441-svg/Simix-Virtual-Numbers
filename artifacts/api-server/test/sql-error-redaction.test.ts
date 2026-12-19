import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  getPublicErrorMessage,
  getSafeErrorMessage,
  isDatabaseError,
} from "../src/lib/http-errors";

test("identifies wrapped Drizzle and PostgreSQL errors", () => {
  const error = {
    name: "DrizzleQueryError",
    query: "SELECT * FROM users WHERE email = $1",
    params: ["private@example.test"],
    cause: {
      code: "23505",
      detail: "duplicate key value",
    },
  };

  assert.equal(isDatabaseError(error), true);
  assert.equal(getSafeErrorMessage(error), "Une erreur interne est survenue.");
});

test("redacts PostgreSQL errors even when the driver error is not wrapped", () => {
  assert.equal(
    getSafeErrorMessage({ code: "42P01", message: "relation users does not exist" }),
    "Une erreur interne est survenue.",
  );
});

test("preserves non-database provider errors for existing diagnostics", () => {
  assert.equal(getSafeErrorMessage(new Error("Fournisseur indisponible")), "Fournisseur indisponible");
});

test("hides all server-error details but keeps client validation messages", () => {
  assert.equal(
    getPublicErrorMessage(new Error("SQL syntax and connection details"), 500),
    "Une erreur interne est survenue.",
  );
  assert.equal(getPublicErrorMessage(new Error("Format invalide"), 400), "Format invalide");
});
