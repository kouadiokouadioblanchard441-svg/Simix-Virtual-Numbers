import assert from "node:assert/strict";
import test from "node:test";
import {
  amoinActivationBlockReason,
  shouldRetryAmoinPaymentFollowup,
  shouldRunAmoinCycle,
} from "../src/lib/amoin-control";

const ready = {
  enabled: true,
  encryptionConfigured: true,
  groqKeyConfigured: true,
  groqModelConfigured: true,
  emailConfigured: true,
};

test("a disabled agent can always be paused, even if setup is incomplete", () => {
  assert.equal(amoinActivationBlockReason({
    enabled: false,
    encryptionConfigured: false,
    groqKeyConfigured: false,
    groqModelConfigured: false,
    emailConfigured: false,
  }), null);
  assert.equal(shouldRunAmoinCycle(false), false);
});

test("activation requires encryption, an Amoin Groq key and model, and an email provider", () => {
  assert.equal(amoinActivationBlockReason(ready), null);
  assert.equal(amoinActivationBlockReason({ ...ready, encryptionConfigured: false }), "encryption");
  assert.equal(amoinActivationBlockReason({ ...ready, groqKeyConfigured: false }), "groq");
  assert.equal(amoinActivationBlockReason({ ...ready, groqModelConfigured: false }), "groq");
  assert.equal(amoinActivationBlockReason({ ...ready, emailConfigured: false }), "email");
});

test("the worker only starts processing when the persisted enabled flag is true", () => {
  assert.equal(shouldRunAmoinCycle(true), true);
  assert.equal(shouldRunAmoinCycle(false), false);
});

test("queued payment follow-ups retry only while both Amoin switches are enabled", () => {
  assert.equal(shouldRetryAmoinPaymentFollowup({ agentEnabled: true, paymentFollowupsEnabled: true }), true);
  assert.equal(shouldRetryAmoinPaymentFollowup({ agentEnabled: false, paymentFollowupsEnabled: true }), false);
  assert.equal(shouldRetryAmoinPaymentFollowup({ agentEnabled: true, paymentFollowupsEnabled: false }), false);
});
