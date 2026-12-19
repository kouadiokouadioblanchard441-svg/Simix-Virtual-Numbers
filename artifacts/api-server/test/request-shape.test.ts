import { strict as assert } from "node:assert";
import { test } from "node:test";
import { getInputShapeError } from "../src/middlewares/request-shape";

test("request shape validation accepts legitimate punctuation and multilingual text", () => {
  assert.equal(
    getInputShapeError({
      fullName: "L'équipe d'Abidjan",
      message: "Texte valide: apostrophes, accents, & caractères spéciaux.",
    }),
    null,
  );
});

test("request shape validation rejects prototype-pollution keys and oversized fields", () => {
  assert.equal(
    getInputShapeError(JSON.parse('{"__proto__":{"polluted":true}}')),
    "invalid_key",
  );
  assert.equal(getInputShapeError({ [ "k".repeat(129) ]: "value" }), "invalid_key");
  assert.equal(getInputShapeError({ value: "long" }, 3), "invalid_string");
});

test("request shape validation bounds nesting, collections, and numeric values", () => {
  let nested: unknown = "leaf";
  for (let index = 0; index < 26; index += 1) nested = { nested };
  assert.equal(getInputShapeError(nested), "too_deep");
  assert.equal(getInputShapeError(Array.from({ length: 10_001 }, () => null)), "too_many_items");
  assert.equal(getInputShapeError({ value: Number.POSITIVE_INFINITY }), "invalid_number");
});
