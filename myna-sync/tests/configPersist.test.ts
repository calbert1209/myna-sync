import { strict as assert } from "assert";

import type { MynaSyncPluginSettings } from "../src/baseTypes";
import {
  resolveRuntimeSecrets,
  sanitizeSettingsForSave,
} from "../src/configPersist";

const BASE_SETTINGS: MynaSyncPluginSettings = {
  s3: {
    s3Endpoint: "https://s3.us-east-1.amazonaws.com",
    s3Region: "us-east-1",
    s3AccessKeyID: "acc",
    s3SecretAccessKeySecretId: "myna-s3-secret",
    s3BucketName: "my-vault-bucket",
    forcePathStyle: false,
    remotePrefix: "vault/",
    preset: "aws",
  },
  passwordSecretId: "myna-enc-password",
  serviceType: "s3",
  encryptionMethod: "openssl-base64",
  currLogLevel: "info",
  ignorePaths: ["somefoldertoignore"],
  enableStatusBarInfo: true,
};

describe("Config Persist & SecretStorage tests", () => {
  it("should strip runtime secrets on sanitizeSettingsForSave without obfuscating JSON", () => {
    const dirty: MynaSyncPluginSettings = {
      ...BASE_SETTINGS,
      s3: {
        ...BASE_SETTINGS.s3,
        s3SecretAccessKey: "raw-secret-key",
      },
      password: "raw-encryption-password",
    };

    const saved = sanitizeSettingsForSave(dirty);

    assert.equal("s3SecretAccessKey" in saved.s3, false);
    assert.equal("password" in saved, false);
    assert.equal(saved.s3.s3SecretAccessKeySecretId, "myna-s3-secret");
    assert.equal(saved.passwordSecretId, "myna-enc-password");
    assert.equal(saved.s3.s3BucketName, "my-vault-bucket");

    // Plain JSON round-trip preserves structure without obfuscation
    const roundTripped = JSON.parse(
      JSON.stringify(saved)
    ) as MynaSyncPluginSettings;
    assert.deepEqual(roundTripped, saved);
  });

  it("should resolve SecretStorage IDs into a runtime clone without mutating persisted settings", () => {
    const secrets = new Map<string, string>([
      ["myna-s3-secret", "sec-测试中文-🍎"],
      ["myna-enc-password", "super-secret-pass"],
    ]);
    const mockStorage = {
      getSecret: (id: string) => secrets.get(id) ?? null,
    };

    const resolved = resolveRuntimeSecrets(mockStorage, BASE_SETTINGS);

    assert.equal(resolved.s3.s3SecretAccessKey, "sec-测试中文-🍎");
    assert.equal(resolved.password, "super-secret-pass");
    assert.equal("s3SecretAccessKey" in BASE_SETTINGS.s3, false);
    assert.equal("password" in BASE_SETTINGS, false);
  });

  it("should default empty secret IDs to empty strings", () => {
    const noSecrets: MynaSyncPluginSettings = {
      ...BASE_SETTINGS,
      s3: {
        ...BASE_SETTINGS.s3,
        s3SecretAccessKeySecretId: "",
      },
      passwordSecretId: "",
    };
    const mockStorage = {
      getSecret: () => null,
    };

    const resolved = resolveRuntimeSecrets(mockStorage, noSecrets);
    assert.equal(resolved.s3.s3SecretAccessKey, "");
    assert.equal(resolved.password, "");
  });

  it("should throw a clear error when a configured secret ID is missing from SecretStorage", () => {
    const mockStorage = {
      getSecret: () => null,
    };

    assert.throws(
      () => resolveRuntimeSecrets(mockStorage, BASE_SETTINGS),
      /myna-s3-secret/
    );
  });
});
