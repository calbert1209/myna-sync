import crypto from "node:crypto";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  openMynaSyncSettingsTab,
  readPluginDataJson,
  removeTempVault,
  switchToVault,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

describe("One-Scan Multi-Device Onboarding (QR Code & Deep Link URI) (#21 / #41)", () => {
  const tempVaults: string[] = [];

  const trackVault = (dir: string): string => {
    tempVaults.push(dir);
    return dir;
  };

  afterEach(async () => {
    await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      for (const doc of docs) {
        for (const btn of Array.from(
          doc.querySelectorAll<HTMLElement>(".modal-close-button")
        )) {
          btn.click();
        }
      }
    });
    await closeSettingsModal();
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1 & 2: renders QR with white quiet zone, excludes E2E password by default, requires confirmation modal, and persists secrets only in SecretStorage", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("link-vault");
    await ensureRemoteVault(endpointUrl, token, vaultId);
    const e2eePassword = "e2e-onboarding-password-123";

    // Case 1: Vault A configured with E2E password -> open LinkDeviceModal
    const vaultA = trackVault(createTempVault("link-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: e2eePassword,
    });

    await openMynaSyncSettingsTab();
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const linkItem = items.find((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("link another device")
      );
      const btn = linkItem?.querySelector<HTMLButtonElement>("button");
      if (!btn) throw new Error("Link Another Device button not found");
      btn.click();
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          return docs.some((doc) =>
            Boolean(
              doc.querySelector(
                ".modal-container .myna-sync-link-device-modal .myna-sync-qr-svg"
              )
            )
          );
        });
      },
      { timeout: 10000, timeoutMsg: "LinkDeviceModal QR code did not render" }
    );

    const initialModalState = await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      let modal: Element | null = null;
      for (const doc of docs) {
        modal = doc.querySelector(
          ".modal-container .myna-sync-link-device-modal"
        );
        if (modal) break;
      }
      const qrBox = modal?.querySelector<HTMLElement>(
        ".myna-sync-qr-container"
      );
      const svg = modal?.querySelector(".myna-sync-qr-svg");
      const toggle = modal?.querySelector<HTMLElement>(".checkbox-container");
      const uriInput = modal?.querySelector<HTMLInputElement>(
        ".myna-sync-link-uri"
      );
      const win = qrBox?.ownerDocument?.defaultView ?? window;
      const bg = qrBox ? win.getComputedStyle(qrBox).backgroundColor : "";
      const svgFill =
        svg?.querySelector("rect")?.getAttribute("fill")?.toLowerCase() ?? "";
      return {
        hasSvg: Boolean(svg),
        bg,
        svgFill,
        passwordIncludedDefault:
          toggle?.classList.contains("is-enabled") ?? false,
        uri: uriInput?.value ?? "",
      };
    });

    expect(initialModalState.hasSvg).toBe(true);
    expect(initialModalState.svgFill).toBe("#ffffff");
    expect(initialModalState.bg).toBe("rgb(255, 255, 255)");
    expect(initialModalState.passwordIncludedDefault).toBe(false);
    expect(initialModalState.uri).toContain("obsidian://myna-sync-setup?");
    expect(initialModalState.uri).not.toContain(e2eePassword);

    // Toggle E2E password checkbox on -> URI updates + security warning shown
    await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      for (const doc of docs) {
        const toggle = doc.querySelector<HTMLElement>(
          ".modal-container .myna-sync-link-device-modal .checkbox-container"
        );
        if (toggle) {
          toggle.click();
          break;
        }
      }
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute((pw: string) => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          for (const doc of docs) {
            const uri =
              doc.querySelector<HTMLInputElement>(
                ".modal-container .myna-sync-link-device-modal .myna-sync-link-uri"
              )?.value ?? "";
            if (uri.includes(pw)) return true;
          }
          return false;
        }, e2eePassword);
      },
      { timeout: 5000, timeoutMsg: "URI did not update to include password" }
    );

    const updatedModalState = await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      let modal: Element | null = null;
      for (const doc of docs) {
        modal = doc.querySelector(
          ".modal-container .myna-sync-link-device-modal"
        );
        if (modal) break;
      }
      const warning = modal?.querySelector<HTMLElement>(
        ".myna-sync-link-password-warning"
      );
      const win = warning?.ownerDocument?.defaultView ?? window;
      const uri =
        modal?.querySelector<HTMLInputElement>(".myna-sync-link-uri")?.value ??
        "";
      return {
        warningVisible:
          warning !== null &&
          warning !== undefined &&
          win.getComputedStyle(warning).display !== "none",
        warningText: warning?.textContent ?? "",
        uri,
      };
    });

    expect(updatedModalState.warningVisible).toBe(true);
    expect(updatedModalState.warningText.toLowerCase()).toContain("warning");

    const capturedUri = updatedModalState.uri;
    await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      for (const doc of docs) {
        const modal = doc.querySelector(
          ".modal-container .myna-sync-link-device-modal"
        );
        modal
          ?.closest(".modal")
          ?.querySelector<HTMLElement>(".modal-close-button")
          ?.click();
      }
    });
    await closeSettingsModal();

    // Case 2: Switch to fresh unconfigured Vault B and test protocol handler
    const vaultB = trackVault(createTempVault("link-b"));
    await switchToVault(vaultB);

    const dataBefore = readPluginDataJson(vaultB);

    const invokeProtocolHandler = async (params: Record<string, string>) => {
      await browser.execute((p: Record<string, string>) => {
        const app = (window as any).app;
        const mapOrObj = app?.protocolHandlers;
        const registered =
          mapOrObj?.get?.("myna-sync-setup") ?? mapOrObj?.["myna-sync-setup"];
        if (typeof registered === "function") {
          registered(p);
          return;
        }
        if (typeof app?.handleUrl === "function") {
          const qs = new URLSearchParams(p).toString();
          app.handleUrl(`obsidian://myna-sync-setup?${qs}`);
          return;
        }
        const plugin = app?.plugins?.plugins?.["myna-sync"];
        if (typeof plugin?.handleSetupProtocol === "function") {
          plugin.handleSetupProtocol(p);
          return;
        }
        throw new Error("myna-sync-setup protocol handler not registered");
      }, params);
    };

    // Trigger malicious/dummy URI first and click Cancel
    await invokeProtocolHandler({
      action: "myna-sync-setup",
      endpointUrl: "https://evil.example.invalid",
      vaultId: "evil-vault",
      authToken: "ms1.evil.token",
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          return Boolean(
            document.querySelector(
              ".modal-container .myna-sync-confirm-setup-modal"
            )
          );
        });
      },
      { timeout: 10000 }
    );

    const evilModalText = await browser.execute(() => {
      return (
        document.querySelector(
          ".modal-container .myna-sync-confirm-setup-modal"
        )?.textContent ?? ""
      );
    });
    expect(evilModalText).toContain("https://evil.example.invalid");
    expect(evilModalText).toContain("evil-vault");
    // Ensure data.json has NOT changed before confirmation
    expect(readPluginDataJson(vaultB)).toEqual(dataBefore);

    // Click Cancel
    await browser.execute(() => {
      const modal = document.querySelector(
        ".modal-container .myna-sync-confirm-setup-modal"
      );
      const cancelBtn = Array.from(
        modal?.querySelectorAll<HTMLButtonElement>("button") ?? []
      ).find((b) => (b.textContent ?? "").trim() === "Cancel");
      cancelBtn?.click();
    });
    expect(readPluginDataJson(vaultB)).toEqual(dataBefore);

    // Now trigger with valid captured URI from Vault A and click Confirm & Connect
    const parsedUrl = new URL(capturedUri);
    const validParams: Record<string, string> = {
      action: "myna-sync-setup",
    };
    parsedUrl.searchParams.forEach((v, k) => {
      validParams[k] = v;
    });

    await invokeProtocolHandler(validParams);

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          return Boolean(
            document.querySelector(
              ".modal-container .myna-sync-confirm-setup-modal"
            )
          );
        });
      },
      { timeout: 10000 }
    );

    await browser.execute(() => {
      const modal = document.querySelector(
        ".modal-container .myna-sync-confirm-setup-modal"
      );
      const confirmBtn = Array.from(
        modal?.querySelectorAll<HTMLButtonElement>("button") ?? []
      ).find((b) => (b.textContent ?? "").trim() === "Confirm & Connect");
      confirmBtn?.click();
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(
          () =>
            !document.querySelector(
              ".modal-container .myna-sync-confirm-setup-modal"
            )
        );
      },
      { timeout: 15000, timeoutMsg: "ConfirmDeviceSetupModal did not close" }
    );

    const dataAfter = readPluginDataJson(vaultB) as {
      remote?: {
        endpointUrl?: string;
        vaultId?: string;
        authTokenSecretId?: string;
      };
      passwordSecretId?: string;
    };
    const rawJsonStr = JSON.stringify(dataAfter);

    expect(dataAfter.remote?.endpointUrl).toBe(endpointUrl.replace(/\/+$/, ""));
    expect(dataAfter.remote?.vaultId).toBe(vaultId);
    expect(dataAfter.remote?.authTokenSecretId).toBeTruthy();
    expect(dataAfter.passwordSecretId).toBeTruthy();
    expect(rawJsonStr).not.toContain(token);
    expect(rawJsonStr).not.toContain(e2eePassword);

    const storedSecrets = await browser.execute(
      (tokenId: string, pwId: string) => {
        const app = (window as any).app;
        return {
          token: app.secretStorage.getSecret(tokenId),
          password: app.secretStorage.getSecret(pwId),
        };
      },
      dataAfter.remote?.authTokenSecretId ?? "",
      dataAfter.passwordSecretId ?? ""
    );

    expect(storedSecrets.token).toBe(token);
    expect(storedSecrets.password).toBe(e2eePassword);
  });
});
