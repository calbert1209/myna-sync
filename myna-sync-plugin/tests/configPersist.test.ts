import { strict as assert } from "assert";

import {
  DEFAULT_REMOTE_CONFIG,
  type MynaSyncPluginSettings,
} from "../src/baseTypes";
import {
  resolveRuntimeSecrets,
  sanitizeSettingsForSave,
} from "../src/configPersist";

const BASE_SETTINGS: MynaSyncPluginSettings = {
  remote: {
    endpointUrl: "https://sync.example.com",
    authTokenSecretId: "myna-auth-token",
    vaultId: "default",
  },
  passwordSecretId: "myna-enc-password",
  serviceType: "myna",
  encryptionMethod: "openssl-base64",
  currLogLevel: "info",
  ignorePaths: ["somefoldertoignore"],
  enableStatusBarInfo: true,
};

describe("Config Persist & SecretStorage tests", () => {
  it("should strip runtime secrets on sanitizeSettingsForSave without obfuscating JSON", () => {
    const dirty: MynaSyncPluginSettings = {
      ...BASE_SETTINGS,
      remote: {
        ...BASE_SETTINGS.remote,
        authToken: "raw-bearer-token",
      },
      password: "raw-encryption-password",
    };

    const saved = sanitizeSettingsForSave(dirty);

    assert.equal("authToken" in saved.remote, false);
    assert.equal("password" in saved, false);
    assert.equal("authToken" in dirty.remote, true);
    assert.equal("password" in dirty, true);
    assert.equal(saved.remote.authTokenSecretId, "myna-auth-token");
    assert.equal(saved.passwordSecretId, "myna-enc-password");
    assert.equal(saved.remote.endpointUrl, "https://sync.example.com");
    assert.equal(saved.remote.vaultId, "default");

    // Plain JSON round-trip preserves structure without obfuscation
    const roundTripped = JSON.parse(
      JSON.stringify(saved)
    ) as MynaSyncPluginSettings;
    assert.deepEqual(roundTripped, saved);
  });

  it("should resolve SecretStorage IDs into a runtime clone without mutating persisted settings", () => {
    const secrets = new Map<string, string>([
      ["myna-auth-token", "tok-测试中文-🍎"],
      ["myna-enc-password", "super-secret-pass"],
    ]);
    const mockStorage = {
      getSecret: (id: string) => secrets.get(id) ?? null,
    };

    const resolved = resolveRuntimeSecrets(mockStorage, BASE_SETTINGS);

    assert.equal(resolved.remote.authToken, "tok-测试中文-🍎");
    assert.equal(resolved.password, "super-secret-pass");
    assert.equal("authToken" in BASE_SETTINGS.remote, false);
    assert.equal("password" in BASE_SETTINGS, false);
  });

  it("should default empty secret IDs to empty strings", () => {
    const noSecrets: MynaSyncPluginSettings = {
      ...BASE_SETTINGS,
      remote: {
        ...BASE_SETTINGS.remote,
        authTokenSecretId: "",
      },
      passwordSecretId: "",
    };
    const mockStorage = {
      getSecret: () => null,
    };

    const resolved = resolveRuntimeSecrets(mockStorage, noSecrets);
    assert.equal(resolved.remote.authToken, "");
    assert.equal(resolved.password, "");
  });

  it("should initialize remote from DEFAULT_REMOTE_CONFIG when missing", () => {
    const legacySettings = {
      serviceType: "myna",
      passwordSecretId: "",
    } as unknown as MynaSyncPluginSettings;
    const mockStorage = {
      getSecret: () => null,
    };

    const resolved = resolveRuntimeSecrets(mockStorage, legacySettings);
    assert.deepEqual(resolved.remote, {
      ...DEFAULT_REMOTE_CONFIG,
      authToken: "",
    });
    assert.equal(resolved.password, "");
    assert.equal("remote" in legacySettings, false);
  });

  it("should throw a clear error when a configured secret ID is missing from SecretStorage", () => {
    const mockStorage = {
      getSecret: () => null,
    };

    assert.throws(
      () => resolveRuntimeSecrets(mockStorage, BASE_SETTINGS),
      /myna-auth-token/
    );

    const missingPasswordSettings: MynaSyncPluginSettings = {
      ...BASE_SETTINGS,
      remote: {
        ...BASE_SETTINGS.remote,
        authTokenSecretId: "",
      },
    };
    assert.throws(
      () => resolveRuntimeSecrets(mockStorage, missingPasswordSettings),
      /myna-enc-password/
    );
  });
});
