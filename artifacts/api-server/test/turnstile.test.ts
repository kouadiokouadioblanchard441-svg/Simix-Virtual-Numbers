import assert from "node:assert/strict";
import test from "node:test";
import {
  validateTurnstileSiteverifyResponse,
  verifyTurnstileToken,
} from "../src/lib/turnstile";
import { requireTurnstile } from "../src/middlewares/turnstile";
import type { Request, Response } from "express";

const allowedHostnames = ["simix.site", "www.simix.site"];

function createResponseMock() {
  return {
    statusCode: 200,
    body: null as unknown,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

test("Turnstile accepts only successful tokens with the expected hostname and action", () => {
  assert.deepEqual(
    validateTurnstileSiteverifyResponse({
      success: true,
      hostname: "simix.site",
      action: "register",
    }, "register", allowedHostnames),
    { success: true, errorCodes: [] },
  );

  assert.equal(
    validateTurnstileSiteverifyResponse({
      success: true,
      hostname: "attacker.example",
      action: "register",
    }, "register", allowedHostnames).success,
    false,
  );
  assert.equal(
    validateTurnstileSiteverifyResponse({
      success: true,
      hostname: "simix.site",
      action: "login",
    }, "register", allowedHostnames).success,
    false,
  );
});

test("Turnstile rejects invalid, expired, and already-used tokens", () => {
  const result = validateTurnstileSiteverifyResponse({
    success: false,
    "error-codes": ["timeout-or-duplicate"],
  }, "login", allowedHostnames);
  assert.equal(result.success, false);
  assert.equal(result.failure, "rejected");
  assert.deepEqual(result.errorCodes, ["timeout-or-duplicate"]);
});

test("Turnstile distinguishes server configuration errors from rejected user tokens", () => {
  const invalidSecret = validateTurnstileSiteverifyResponse({
    success: false,
    "error-codes": ["invalid-input-secret"],
  }, "login", allowedHostnames);
  assert.equal(invalidSecret.failure, "not_configured");

  const providerError = validateTurnstileSiteverifyResponse({
    success: false,
    "error-codes": ["internal-error"],
  }, "login", allowedHostnames);
  assert.equal(providerError.failure, "unavailable");
});

test("Turnstile fails closed when its keys are not configured", async () => {
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  const previousSiteKey = process.env.TURNSTILE_SITE_KEY;
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.TURNSTILE_SITE_KEY;
  try {
    const result = await verifyTurnstileToken("token", undefined, "register");
    assert.equal(result.success, false);
    assert.equal(result.failure, "not_configured");
  } finally {
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousSecret;
    if (previousSiteKey === undefined) delete process.env.TURNSTILE_SITE_KEY;
    else process.env.TURNSTILE_SITE_KEY = previousSiteKey;
  }
});

test("Turnstile middleware rejects missing tokens and missing configuration", async () => {
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  const previousSiteKey = process.env.TURNSTILE_SITE_KEY;
  let nextCalled = false;
  const request = { body: {}, headers: {}, ip: "203.0.113.10" } as Request;
  try {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.TURNSTILE_SITE_KEY;
    const unconfigured = createResponseMock();
    await requireTurnstile("register")(request, unconfigured as unknown as Response, () => { nextCalled = true; });
    assert.equal(unconfigured.statusCode, 503);
    assert.equal(nextCalled, false);

    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.TURNSTILE_SITE_KEY = "test-site";
    const missingToken = createResponseMock();
    await requireTurnstile("register")(request, missingToken as unknown as Response, () => { nextCalled = true; });
    assert.equal(missingToken.statusCode, 403);
    assert.equal(nextCalled, false);
  } finally {
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousSecret;
    if (previousSiteKey === undefined) delete process.env.TURNSTILE_SITE_KEY;
    else process.env.TURNSTILE_SITE_KEY = previousSiteKey;
  }
});

test("Turnstile sends tokens to Cloudflare Siteverify and checks the response", async () => {
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  const previousSiteKey = process.env.TURNSTILE_SITE_KEY;
  const previousDomains = process.env.TURNSTILE_ALLOWED_HOSTNAMES;
  const previousFetch = globalThis.fetch;
  process.env.TURNSTILE_SECRET_KEY = "test-secret";
  process.env.TURNSTILE_SITE_KEY = "test-site";
  process.env.TURNSTILE_ALLOWED_HOSTNAMES = "simix.site,www.simix.site";
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert.equal(init?.method, "POST");
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("secret"), "test-secret");
    assert.equal(body.get("response"), "test-token");
    assert.equal(body.get("remoteip"), "203.0.113.10");
    return new Response(JSON.stringify({
      success: true,
      hostname: "simix.site",
      action: "register",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await verifyTurnstileToken("test-token", "203.0.113.10", "register");
    assert.deepEqual(result, { success: true, errorCodes: [] });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousSecret;
    if (previousSiteKey === undefined) delete process.env.TURNSTILE_SITE_KEY;
    else process.env.TURNSTILE_SITE_KEY = previousSiteKey;
    if (previousDomains === undefined) delete process.env.TURNSTILE_ALLOWED_HOSTNAMES;
    else process.env.TURNSTILE_ALLOWED_HOSTNAMES = previousDomains;
  }
});

test("Turnstile Siteverify errors fail closed without exposing provider details", async () => {
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  const previousSiteKey = process.env.TURNSTILE_SITE_KEY;
  const previousFetch = globalThis.fetch;
  process.env.TURNSTILE_SECRET_KEY = "test-secret";
  process.env.TURNSTILE_SITE_KEY = "test-site";
  globalThis.fetch = async () => {
    throw new Error("simulated network outage");
  };
  try {
    const result = await verifyTurnstileToken("test-token", undefined, "support_chat");
    assert.equal(result.success, false);
    assert.equal(result.failure, "unavailable");
    assert.deepEqual(result.errorCodes, ["siteverify-unavailable"]);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousSecret;
    if (previousSiteKey === undefined) delete process.env.TURNSTILE_SITE_KEY;
    else process.env.TURNSTILE_SITE_KEY = previousSiteKey;
  }
});
