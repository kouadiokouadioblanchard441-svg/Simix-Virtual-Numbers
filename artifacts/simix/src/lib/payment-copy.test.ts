import assert from "node:assert/strict";
import test from "node:test";
import { neutralizePaymentAggregatorNames } from "./payment-copy";

test("payment instructions and status messages hide aggregator names", () => {
  assert.equal(
    neutralizePaymentAggregatorNames("FeexPay enverra un code par SMS."),
    "Le prestataire de paiement enverra un code par SMS.",
  );
  assert.equal(
    neutralizePaymentAggregatorNames("Le solde sera crédité après confirmation du virement par FeexPay."),
    "Le solde sera crédité après confirmation du virement par le prestataire de paiement.",
  );
  assert.equal(
    neutralizePaymentAggregatorNames("La confirmation Clapay est encore incertaine."),
    "La confirmation du prestataire de paiement est encore incertaine.",
  );
});

test("every supported aggregator alias is hidden from customer copy", () => {
  const result = neutralizePaymentAggregatorNames("FeexPay, Clapay et BanffPay sont concernés.");
  assert.doesNotMatch(result, /FeexPay|Clapay|BanffPay/i);
  assert.match(result, /prestataire de paiement/);
});
