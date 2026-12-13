import crypto from "node:crypto";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getLimitedToken,
  getServerEnv,
  openMynaSyncSettingsTab,
  removeTempVault,
  seedSecret,
  switchToVault,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function readConnectionUiState(): Promise<{
  statusText: string;
  statusClasses: string;
  vaultOptions: string[];
  encryptionPillText: string;
  tokenDesc: string;
  passwordDesc: string;
}> {
  return await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const statusEl = root.querySelector<HTMLElement>(
      ".myna-sync-connection-status"
    );
    const pillEl = root.querySelector<HTMLElement>(
      ".myna-sync-encryption-pill"
    );

    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const findItem = (needle: string) =>
      items.find((el) =>
        (el.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes(needle)
      );

    const vaultItem = findItem("remote vault");
    const vaultSelect = vaultItem?.querySelector<HTMLSelectElement>("select");
    const vaultOptions = vaultSelect
      ? Array.from(vaultSelect.options).map((o) => o.value)
      : [];

    const tokenItem = findItem("access token");
    const passwordItem = findItem("encryption password");

    return {
      statusText: statusEl?.textContent?.trim() ?? "",
      statusClasses: statusEl?.className ?? "",
      vaultOptions,
      encryptionPillText: pillEl?.textContent?.trim() ?? "",
      tokenDesc:
        tokenItem?.querySelector(".setting-item-description")?.textContent ??
        "",
      passwordDesc:
        passwordItem?.querySelector(".setting-item-description")?.textContent ??
        "",
    };
  });
}

describe("Auto-Fetch Remote Vaults & Inline Connection/Encryption Badges (#10 / #32)", () => {
  const tempVaults: string[] = [];

  const trackVault = (dir: string): string => {
    tempVaults.push(dir);
    return dir;
  };

  afterEach(async () => {
    await closeSettingsModal().catch(() => {});
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("auto-fetches vaults and profile on settings open and refreshes via Check Connectivity", async () => {
    const { endpointUrl } = getServerEnv();
    const limitedToken = getLimitedToken();
    const vaultAlpha = uniqueId("vault-alpha");
    const vaultBeta = uniqueId("vault-beta");
    const vaultGamma = uniqueId("vault-gamma");

    await ensureRemoteVault(endpointUrl, limitedToken, vaultAlpha);
    await ensureRemoteVault(endpointUrl, limitedToken, vaultBeta);

    const vaultDir = trackVault(createTempVault("conn-badges-1"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token: limitedToken,
      vaultId: vaultAlpha,
    });

    await openMynaSyncSettingsTab();

    await browser.waitUntil(
      async () => {
        const state = await readConnectionUiState();
        return (
          state.statusClasses.includes("is-connected") &&
          state.vaultOptions.includes(vaultAlpha) &&
          state.vaultOptions.includes(vaultBeta)
        );
      },
      {
        timeout: 15000,
        interval: 250,
        timeoutMsg:
          "Expected settings tab to auto-fetch profile and populate vaults",
      }
    );

    const initial = await readConnectionUiState();
    expect(initial.statusText).toContain("Connected as e2e-limited");
    expect(initial.statusText).toContain("Max file: 5 MB");
    const initialCountMatch = initial.statusText.match(/(\d+)\s+vault\(s\)/);
    expect(initialCountMatch).not.toBeNull();
    const initialVaultCount = Number(initialCountMatch?.[1] ?? "0");
    expect(initialVaultCount).toBeGreaterThanOrEqual(2);

    // Create a third remote vault and click Check Connectivity.
    await ensureRemoteVault(endpointUrl, limitedToken, vaultGamma);

    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const checkItem = items.find((el) =>
        (el.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("check connectivity")
      );
      const checkBtn = checkItem?.querySelector<HTMLButtonElement>("button");
      if (!checkBtn) {
        throw new Error("Check Connectivity button not found");
      }
      checkBtn.click();
    });

    await browser.waitUntil(
      async () => {
        const state = await readConnectionUiState();
        return state.vaultOptions.includes(vaultGamma);
      },
      {
        timeout: 15000,
        interval: 250,
        timeoutMsg:
          "Expected Check Connectivity to refresh vaults with vault-gamma",
      }
    );

    const refreshed = await readConnectionUiState();
    expect(refreshed.statusText).toContain(`${initialVaultCount + 1} vault(s)`);
  });

  it("displays encryption status pill and plain-language descriptions", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("vault-enc");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("conn-badges-2"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    await openMynaSyncSettingsTab();

    const unencrypted = await readConnectionUiState();
    expect(unencrypted.encryptionPillText).toBe(
      "Unencrypted (files stored in plaintext)"
    );
    expect(unencrypted.tokenDesc).not.toContain("data.json");
    expect(unencrypted.tokenDesc).not.toContain("SecretStorage");
    expect(unencrypted.passwordDesc).not.toContain("data.json");
    expect(unencrypted.passwordDesc).not.toContain("SecretStorage");

    await closeSettingsModal();

    // Seed encryption password and reopen Settings.
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
      password: "e2e-pill-password",
    });

    await openMynaSyncSettingsTab();
    const encrypted = await readConnectionUiState();
    expect(encrypted.encryptionPillText).toBe("End-to-end encrypted");
  });

  it("shows quiet inline errors for 401 invalid token and missing SecretStorage secret", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("vault-err");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("conn-badges-3"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token: "ms1.invalid.token",
      vaultId,
    });

    // Clear any existing notices before opening settings.
    await browser.execute(() => {
      for (const el of Array.from(document.querySelectorAll(".notice"))) {
        el.remove();
      }
    });

    await openMynaSyncSettingsTab();

    await browser.waitUntil(
      async () => {
        const state = await readConnectionUiState();
        return (
          state.statusClasses.includes("is-error") &&
          state.statusText.includes("401/403")
        );
      },
      {
        timeout: 15000,
        interval: 250,
        timeoutMsg: "Expected inline 401/403 error banner",
      }
    );

    const noticesAfter401 = await browser.execute(() =>
      Array.from(document.querySelectorAll(".notice")).map((n) =>
        (n.textContent ?? "").trim()
      )
    );
    expect(noticesAfter401.length).toBe(0);

    await closeSettingsModal();

    // Point authTokenSecretId to a non-existent secret ID.
    await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.plugins?.["myna-sync"];
      plugin.settings.remote.authTokenSecretId = "missing-nonexistent-secret";
      await plugin.saveSettings();
    });

    await openMynaSyncSettingsTab();
    const missingState = await readConnectionUiState();
    expect(missingState.statusClasses).toContain("is-error");
    expect(missingState.statusText).toContain(
      "Token missing or not configured"
    );

    const noticesAfterMissing = await browser.execute(() =>
      Array.from(document.querySelectorAll(".notice")).map((n) =>
        (n.textContent ?? "").trim()
      )
    );
    expect(noticesAfterMissing.length).toBe(0);

    // Ensure seedSecret still works cleanly as a sanity check.
    await seedSecret(vaultDir, "e2e-auth-token", token);
  });

  it("guards against stale async DOM updates when Settings is closed mid-fetch", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("vault-stale");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("conn-badges-4"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    await browser.execute(() => {
      (window as any).__e2eErrors = [];
      (window as any).__e2eOnError = (e: ErrorEvent) => {
        (window as any).__e2eErrors.push(e.message);
      };
      (window as any).__e2eOnRejection = (e: PromiseRejectionEvent) => {
        (window as any).__e2eErrors.push(String(e.reason));
      };
      window.addEventListener("error", (window as any).__e2eOnError);
      window.addEventListener(
        "unhandledrejection",
        (window as any).__e2eOnRejection
      );
    });

    await openMynaSyncSettingsTab();
    await closeSettingsModal();
    await browser.pause(1000);

    const errors: string[] = await browser.execute(() => {
      window.removeEventListener("error", (window as any).__e2eOnError);
      window.removeEventListener(
        "unhandledrejection",
        (window as any).__e2eOnRejection
      );
      return (window as any).__e2eErrors ?? [];
    });

    expect(errors).toEqual([]);
  });
});
