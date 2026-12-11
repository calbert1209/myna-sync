import { strict as assert } from "assert";
// biome-ignore lint/suspicious/noShadowRestrictedNames: aggregate-error polyfill for ES2018 target
import AggregateError from "aggregate-error";
import { translateCryptoError } from "../src/cryptoErrors";

describe("translateCryptoError", () => {
  it("translates password_not_matched and password_or_method_not_matched_or_remote_not_encrypted", () => {
    for (const raw of [
      "password_not_matched",
      "password_or_method_not_matched_or_remote_not_encrypted",
      "cannot decrypt name=U2FsdGVkX1_abc",
      "cannot decrypt content",
    ]) {
      const res = translateCryptoError(new Error(raw));
      assert.ok(res, `Expected translation for ${raw}`);
      assert.equal(res.cause, "wrong_password_or_mixed");
      assert.ok(
        res.message.toLowerCase().includes("password"),
        `Expected actionable password explanation, got: ${res.message}`
      );
      assert.equal(
        res.message.includes("password_or_method_not_matched"),
        false
      );
    }
  });

  it("translates AES-CBC 'Data P must be a multiple of 16 long' error", () => {
    const res = translateCryptoError(
      new Error("Data P must be a multiple of 16 long")
    );
    assert.ok(res);
    assert.equal(res.cause, "wrong_password_or_mixed");
    assert.ok(res.message.toLowerCase().includes("mixed"));
    assert.equal(res.message.includes("multiple of 16"), false);
  });

  it("translates remote_encrypted_local_no_password", () => {
    const res = translateCryptoError(
      new Error("remote_encrypted_local_no_password")
    );
    assert.ok(res);
    assert.equal(res.cause, "remote_encrypted_no_local_password");
    assert.ok(res.message.toLowerCase().includes("no encryption password"));
  });

  it("translates encryption_method_not_matched and unknown_encryption_method", () => {
    const res1 = translateCryptoError(
      new Error("encryption_method_not_matched")
    );
    assert.ok(res1);
    assert.equal(res1.cause, "method_mismatch");

    const res2 = translateCryptoError(new Error("unknown_encryption_method"));
    assert.ok(res2);
    assert.equal(res2.cause, "unknown_method");
  });

  it("unwraps AggregateError containing a crypto error", () => {
    const agg = new AggregateError([
      new Error("Data P must be a multiple of 16 long"),
    ]);
    const res = translateCryptoError(agg);
    assert.ok(res);
    assert.equal(res.cause, "wrong_password_or_mixed");
  });

  it("returns null for non-crypto errors", () => {
    assert.equal(translateCryptoError(new Error("Network timeout")), null);
    assert.equal(translateCryptoError("plain string error"), null);
  });
});
