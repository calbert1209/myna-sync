import { strict as assert } from "node:assert";
import QRCode from "qrcode";
import type { MynaSyncPluginSettings } from "../src/baseTypes";
import { sanitizeSettingsForSave } from "../src/configPersist";
import {
  applyDeviceSetupSecretsAndSettings,
  buildSetupDeepLinkUri,
  parseSetupDeepLinkParams,
} from "../src/deviceOnboarding";

describe("One-Scan Multi-Device Onboarding (#21)", () => {
  it("excludes E2E password by default and includes it only when opt-in is true", () => {
    const uriWithoutPw = buildSetupDeepLinkUri({
      endpointUrl: "https://sync.example.com",
      vaultId: "personal-vault",
      authToken: "ms1.hmac.token123",
      password: "e2e-secret-password",
    });
    assert.ok(uriWithoutPw.startsWith("obsidian://myna-sync-setup?"));
    assert.equal(uriWithoutPw.includes("e2e-secret-password"), false);

    const uriWithPw = buildSetupDeepLinkUri(
      {
        endpointUrl: "https://sync.example.com",
        vaultId: "personal-vault",
        authToken: "ms1.hmac.token123",
        password: "e2e-secret-password",
      },
      true
    );
    assert.ok(uriWithPw.includes("e2e-secret-password"));
  });

  it("parses valid deep link params and rejects malformed or non-http(s) URLs", () => {
    const ok = parseSetupDeepLinkParams({
      endpointUrl: "https://sync.example.com/",
      vaultId: "vault-1",
      authToken: "ms1.token.abc",
    });
    assert.equal(ok.valid, true);
    if (ok.valid) {
      assert.equal(ok.payload.endpointUrl, "https://sync.example.com");
      assert.equal(ok.payload.vaultId, "vault-1");
      assert.equal(ok.payload.authToken, "ms1.token.abc");
      assert.equal(ok.payload.password, undefined);
    }

    const badScheme = parseSetupDeepLinkParams({
      endpointUrl: "javascript:alert(1)",
      vaultId: "vault-1",
      authToken: "ms1.token.abc",
    });
    assert.equal(badScheme.valid, false);

    const missingToken = parseSetupDeepLinkParams({
      endpointUrl: "https://sync.example.com",
      vaultId: "vault-1",
    });
    assert.equal(missingToken.valid, false);
  });

  it("persists secrets exclusively in SecretStorage and writes zero raw secrets to settings", async () => {
    const secretMap = new Map<string, string>();
    const secretStorage = {
      getSecret: (id: string) => secretMap.get(id) ?? null,
      setSecret: (id: string, val: string) => {
        secretMap.set(id, val);
      },
    };
    const settings: MynaSyncPluginSettings = {
      remote: { endpointUrl: "", vaultId: "", authTokenSecretId: "" },
      serviceType: "myna",
      passwordSecretId: "",
    };

    const ids = await applyDeviceSetupSecretsAndSettings(
      secretStorage,
      settings,
      {
        endpointUrl: "https://sync.example.com",
        vaultId: "my-vault",
        authToken: "ms1.raw.secret.token",
        password: "my-raw-e2e-password",
      }
    );

    assert.equal(secretMap.get(ids.authTokenSecretId), "ms1.raw.secret.token");
    assert.equal(secretMap.get(ids.passwordSecretId), "my-raw-e2e-password");

    const sanitizedJson = JSON.stringify(sanitizeSettingsForSave(settings));
    assert.equal(sanitizedJson.includes("ms1.raw.secret.token"), false);
    assert.equal(sanitizedJson.includes("my-raw-e2e-password"), false);
  });

  it("generates a scannable QR code SVG within comfortable version bounds for realistic Cloud Run payload", async () => {
    const realisticUri = buildSetupDeepLinkUri({
      endpointUrl: "https://myna-sync-server-abcdef1234-uc.a.run.app",
      vaultId: "personal-notes",
      authToken:
        "ms1.eyJzdWIiOiJhbGJlcnQiLCJpYXQiOjE3MzAwMDAwMDB9.hmacsig1234567890",
    });
    const qrData = QRCode.create(realisticUri, { errorCorrectionLevel: "M" });
    assert.ok(
      qrData.version <= 12,
      `Expected QR version <= 12, got ${qrData.version}`
    );

    const svg = await QRCode.toString(realisticUri, {
      type: "svg",
      margin: 2,
      color: { dark: "#000000", light: "#ffffff" },
    });
    assert.ok(svg.includes("<svg"));
    assert.ok(svg.includes("#ffffff"));
  });
});
