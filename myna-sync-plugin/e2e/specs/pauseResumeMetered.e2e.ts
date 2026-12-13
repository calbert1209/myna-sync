import crypto from "node:crypto";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  listRemoteObjects,
  openMynaSyncSettingsTab,
  readPluginDataJson,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

describe("Pause/Resume Sync & Metered Network Awareness (#20 / #40)", () => {
  const tempVaults: string[] = [];

  const trackVault = (dir: string): string => {
    tempVaults.push(dir);
    return dir;
  };

  afterEach(async () => {
    await closeSettingsModal();
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1, 2 & 3: pauses/resumes auto-sync across reload, allows manual sync, and guards metered connections", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("pause-metered");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("pause-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultA, "paused-test.md", "# Paused Test\n");

    // Case 1: Pause auto-sync via Command Palette
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:toggle-pause-auto-sync");
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const status = document.querySelector(
            ".status-bar .myna-sync-status-bar-item"
          );
          return (status?.textContent ?? "").includes("Sync paused");
        });
      },
      { timeout: 10000, timeoutMsg: "Status bar did not show Sync paused" }
    );

    const ribbonLabel = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return plugin?.syncRibbon?.getAttribute("aria-label") ?? "";
    });
    expect(ribbonLabel).toBe("Sync paused");

    // Trigger auto sync while paused -> should skip silently
    await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      await plugin.syncRun("auto");
    });
    const remoteWhilePaused = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteWhilePaused.some((o) => o.key === "paused-test.md")).toBe(
      false
    );

    // Reload Obsidian on same vault and verify "Sync paused" persists
    await switchToVault(vaultA);
    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const status = document.querySelector(
            ".status-bar .myna-sync-status-bar-item"
          );
          return (status?.textContent ?? "").includes("Sync paused");
        });
      },
      {
        timeout: 10000,
        timeoutMsg: "Sync paused did not persist in status bar after reload",
      }
    );

    // Case 2: Manual sync while paused still works, and resume works
    await triggerSyncAndWait();
    const remoteAfterManual = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteAfterManual.some((o) => o.key === "paused-test.md")).toBe(
      true
    );

    // Resume via Command Palette
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:toggle-pause-auto-sync");
    });
    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
          return plugin?.settings?.syncPaused === false;
        });
      },
      { timeout: 5000 }
    );

    // Case 3: Enable Pause auto-sync on metered/cellular networks in Settings
    await openMynaSyncSettingsTab();
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const meteredItem = items.find((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("metered/cellular")
      );
      const toggle = meteredItem?.querySelector<HTMLElement>(
        ".checkbox-container"
      );
      if (!toggle) throw new Error("Metered network toggle not found");
      if (!toggle.classList.contains("is-enabled")) {
        toggle.click();
      }
    });
    await browser.pause(150);
    await closeSettingsModal();

    const savedData = readPluginDataJson(vaultA) as Record<string, unknown>;
    expect(savedData.pauseOnMeteredNetwork).toBe(true);

    // Stub navigator.connection as cellular + saveData: true
    await writeVaultFile(vaultA, "metered.md", "# Metered\n");
    const tooltipWhenMetered = await browser.execute(async () => {
      const origDesc = Object.getOwnPropertyDescriptor(
        Navigator.prototype,
        "connection"
      );
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        get: () => ({ type: "cellular", saveData: true }),
      });
      try {
        const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
        await plugin.syncRun("auto");
        return plugin?.statusBarElement?.getAttribute("aria-label") ?? "";
      } finally {
        if (origDesc) {
          Object.defineProperty(Navigator.prototype, "connection", origDesc);
        }
        delete (navigator as unknown as Record<string, unknown>).connection;
      }
    });

    expect(tooltipWhenMetered.toLowerCase()).toContain("metered");
    const remoteWhileMetered = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteWhileMetered.some((o) => o.key === "metered.md")).toBe(false);

    // Stub navigator.connection to undefined (iOS WKWebView) -> auto sync proceeds
    await browser.execute(async () => {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        get: () => undefined,
      });
      try {
        const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
        await plugin.syncRun("auto");
      } finally {
        delete (navigator as unknown as Record<string, unknown>).connection;
      }
    });

    const remoteAfterRestore = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteAfterRestore.some((o) => o.key === "metered.md")).toBe(true);
  });
});
