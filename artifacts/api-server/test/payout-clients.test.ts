import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { ClapayClient } from "../src/lib/clapay";

const savedFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = savedFetch; });

test("Clapay payout initiation uses the payment CASHIN/API contract and catalogue short code", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({
      signature: "test-signature",
      country: "CI",
      currency: "XOF",
      status_payment: "INITIATED",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const client = new ClapayClient("test-token");
  await client.initiateCashout({
    transaction_id: "payout-test-id",
    additional_infos: { customer_phone: "0700000000" },
    amount: 1000,
    callback_url: "https://example.invalid/payout",
    return_url: "https://example.invalid/admin",
    country_code: "CI",
    operators_code: ["OM"],
    method: "CASHIN",
    tunnel: "API",
    operator_otp: "654321",
  });

  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /\/nowallet\/api\/init\/payment$/);
  assert.equal(requests[0]!.body.method, "CASHIN");
  assert.equal(requests[0]!.body.tunnel, "API");
  assert.deepEqual(requests[0]!.body.operators_code, ["OM"]);
  assert.equal(requests[0]!.body.operator_otp, "654321");
});
