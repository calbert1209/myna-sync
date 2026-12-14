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
  readVaultFile,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

describe("Event-Driven Sync on Edit & Lightweight Change Detection (#22 / #46)", () => {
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

  it("Case 1 & 2: defaults off, supports Settings & Command Palette toggles, debounces edits, and skips ignored paths", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("sync-on-edit");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    // Upgrade-simulated vault: pre-seeded data.json without syncOnEditEnabled
    const upgradeVault = trackVault(
      createTempVault("edit-upgrade", {
        conflictAction: "keep_newer",
        autoRunEveryMilliseconds: -1,
      })
    );
    await switchToVault(upgradeVault);
    await configureVaultPlugin(upgradeVault, {
      endpointUrl,
      token,
      vaultId,
    });

    const upgradeData = readPluginDataJson(upgradeVault);
    expect(upgradeData.syncOnEditEnabled).toBe(false);
    expect(upgradeData.syncOnEditDelayMs).toBe(15000);

    // Fresh vault
    const vaultA = trackVault(createTempVault("edit-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });

    const freshData = readPluginDataJson(vaultA);
    expect(freshData.syncOnEditEnabled).toBe(false);
    expect(freshData.syncOnEditDelayMs).toBe(15000);

    // Modifying a note while Sync on Edit is Off must not schedule an auto-sync
    await browser.execute(async () => {
      const app = (window as any).app;
      await app.vault.create("off-note.md", "created while off");
    });
    await browser.pause(500);
    const hasPendingWhileOff = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.hasPendingEditSync);
    });
    expect(hasPendingWhileOff).toBe(false);
    const remoteWhileOff = await listRemoteObjects(endpointUrl, token, vaultId);
    expect(remoteWhileOff.some((o) => o.key === "off-note.md")).toBe(false);

    // Open Settings -> toggle Sync on edit ON, select 5s (5000 ms)
    await openMynaSyncSettingsTab();
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const toggleItem = items.find(
        (el) =>
          el.querySelector(".setting-item-name")?.textContent?.trim() ===
          "Sync on edit"
      );
      const toggle = toggleItem?.querySelector<HTMLElement>(
        ".checkbox-container"
      );
      if (!toggle) {
        throw new Error(
          `Sync on edit toggle not found (items=${items.length})`
        );
      }
      if (!toggle.classList.contains("is-enabled")) {
        toggle.click();
      }
      const delayItem = items.find(
        (el) =>
          el.querySelector(".setting-item-name")?.textContent?.trim() ===
          "Sync on edit delay"
      );
      const selectEl = delayItem?.querySelector(
        "select"
      ) as HTMLSelectElement | null;
      if (!selectEl) {
        throw new Error("Sync on edit delay select not found");
      }
      selectEl.value = "5000";
      selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await browser.pause(200);
    await closeSettingsModal();

    const afterSettings = readPluginDataJson(vaultA);
    expect(afterSettings.syncOnEditEnabled).toBe(true);
    expect(afterSettings.syncOnEditDelayMs).toBe(5000);

    // Trigger an edit so a debounce timer is pending, then run Toggle Sync on Edit
    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      plugin.settings.autoRunEveryMilliseconds = 60000;
      await plugin.saveSettings();
      await app.vault.create("pending-cancel.md", "pending");
    });
    const pendingBeforeToggle = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.hasPendingEditSync);
    });
    expect(pendingBeforeToggle).toBe(true);

    await browser.execute(() => {
      document.querySelectorAll(".notice").forEach((el) => el.remove());
    });
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:toggle-sync-on-edit");
    });
    await browser.pause(200);

    const noticesOff = await browser.execute(() =>
      Array.from(document.querySelectorAll(".notice")).map(
        (el) => el.textContent ?? ""
      )
    );
    expect(
      noticesOff.some((n: string) => n.includes("Sync on edit disabled"))
    ).toBe(true);
    const dataAfterOff = readPluginDataJson(vaultA);
    expect(dataAfterOff.syncOnEditEnabled).toBe(false);
    expect(dataAfterOff.syncOnEditDelayMs).toBe(5000);
    expect(dataAfterOff.autoRunEveryMilliseconds).toBe(60000);

    const pendingAfterOff = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.hasPendingEditSync);
    });
    expect(pendingAfterOff).toBe(false);

    // Toggle Sync on Edit back ON -> preserves 5000 ms
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:toggle-sync-on-edit");
    });
    await browser.pause(200);
    const dataBackOn = readPluginDataJson(vaultA);
    expect(dataBackOn.syncOnEditEnabled).toBe(true);
    expect(dataBackOn.syncOnEditDelayMs).toBe(5000);

    // Pause auto-sync suspends Sync on Edit without resetting syncOnEditEnabled
    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      plugin.settings.autoRunEveryMilliseconds = -1;
      plugin.settings.syncOnEditDelayMs = 600;
      plugin.settings.ignorePaths = ["drafts/**"];
      await plugin.saveSettings();
      app.commands.executeCommandById("myna-sync:toggle-pause-auto-sync");
    });
    await browser.pause(200);
    await browser.execute(async () => {
      const app = (window as any).app;
      await app.vault.create(
        "paused-edit.md",
        "should not upload while paused"
      );
    });
    await browser.pause(900);
    const remoteWhilePaused = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteWhilePaused.some((o) => o.key === "paused-edit.md")).toBe(
      false
    );
    expect(readPluginDataJson(vaultA).syncOnEditEnabled).toBe(true);

    // Resume auto-sync
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:toggle-pause-auto-sync");
    });
    await browser.pause(200);

    // Case 2: Rapid create, modify, rename, delete coalesce into one debounced "auto" sync
    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      (window as any).__autoSyncCount = 0;
      const origSyncRun = plugin.syncRun.bind(plugin);
      plugin.syncRun = async (src: any, opts: any) => {
        if (src === "auto") {
          (window as any).__autoSyncCount++;
        }
        return await origSyncRun(src, opts);
      };

      const f1 = await app.vault.create("rapid-initial.md", "v1");
      await app.vault.modify(f1, "v2");
      await app.fileManager.renameFile(f1, "rapid-final.md");
      const fTemp = await app.vault.create("temp-del.md", "bye");
      await app.vault.delete(fTemp);
    });

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        return objs.some((o) => o.key === "rapid-final.md");
      },
      { timeout: 10000, timeoutMsg: "Coalesced edit sync did not upload" }
    );
    const autoCount = await browser.execute(
      () => (window as any).__autoSyncCount as number
    );
    expect(autoCount).toBe(1);

    // Ignored path must not schedule an edit sync
    await browser.execute(async () => {
      const app = (window as any).app;
      await app.vault.createFolder("drafts").catch(() => {});
      await app.vault.create("drafts/private.md", "secret draft");
    });
    await browser.pause(900);
    const countAfterIgnored = await browser.execute(
      () => (window as any).__autoSyncCount as number
    );
    expect(countAfterIgnored).toBe(1);
    const remoteAfterIgnored = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteAfterIgnored.some((o) => o.key === "drafts/private.md")).toBe(
      false
    );
  });

  it("Case 3 & 4: prevents startup/pull self-trigger loops, flushes on visibilitychange, and short-circuits idle auto-syncs via vault revision", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("edit-loop-rev");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    // Vault A uploads remote-note.md
    const vaultA = trackVault(createTempVault("edit-loop-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });
    await writeVaultFile(vaultA, "remote-note.md", "# Remote v1\n");
    await triggerSyncAndWait();

    // Case 3.1: Pre-populate Vault B with 20 files and syncOnEditEnabled: true
    const vaultB = trackVault(
      createTempVault("edit-loop-b", {
        syncOnEditEnabled: true,
        syncOnEditDelayMs: 5000,
      })
    );
    for (let i = 1; i <= 20; i++) {
      await writeVaultFile(vaultB, `seed-${i}.md`, `# Seed ${i}\n`);
    }
    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, {
      endpointUrl,
      token,
      vaultId,
    });
    await browser.execute(async () => {
      const plugin = (window as any).app.plugins.getPlugin("myna-sync");
      plugin.settings.syncOnEditEnabled = true;
      plugin.settings.syncOnEditDelayMs = 5000;
      await plugin.saveSettings();
    });
    await browser.pause(400);
    const pendingAfterStartup = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.hasPendingEditSync);
    });
    expect(pendingAfterStartup).toBe(false);

    // Case 3.2: Pull remote-note.md via syncRun and verify no follow-up edit sync is scheduled
    await triggerSyncAndWait();
    const pulled = await readVaultFile(vaultB, "remote-note.md");
    expect(pulled).toBe("# Remote v1\n");
    await browser.pause(400);
    const pendingAfterPull = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.hasPendingEditSync);
    });
    expect(pendingAfterPull).toBe(false);

    // Case 4.1 & 4.2: Idle "auto" sync on Vault B short-circuits without listing objects
    await browser.execute(async () => {
      const plugin = (window as any).app.plugins.getPlugin("myna-sync");
      await plugin.syncRun("auto");
    });
    const wasShortCircuited = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.lastSyncWasShortCircuited);
    });
    expect(wasShortCircuited).toBe(true);

    // Case 3.3: Modify tracked note and dispatch visibilitychange -> hidden to flush immediately
    await browser.execute(async () => {
      const app = (window as any).app;
      const file = app.vault.getAbstractFileByPath("remote-note.md");
      await app.vault.modify(file, "# Remote v1\nEdited before hide\n");
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await browser.waitUntil(
      async () => {
        const pluginIdle = await browser.execute(() => {
          const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
          return !plugin?.isSyncing && !plugin?.hasPendingEditSync;
        });
        return pluginIdle;
      },
      { timeout: 10000, timeoutMsg: "visibilitychange flush did not complete" }
    );
    // Restore visibilityState
    await browser.execute(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
    });

    // Case 4.3: Push a new edit from Vault A (advances server revision), then auto-sync Vault B
    await switchToVault(vaultA);
    await writeVaultFile(vaultA, "vault-a-update.md", "# From A\n");
    await triggerSyncAndWait();

    await switchToVault(vaultB);
    await browser.execute(async () => {
      const plugin = (window as any).app.plugins.getPlugin("myna-sync");
      await plugin.syncRun("auto");
    });
    const shortCircuitedAfterRemoteEdit = await browser.execute(() => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      return Boolean(plugin?.lastSyncWasShortCircuited);
    });
    expect(shortCircuitedAfterRemoteEdit).toBe(false);
    const pulledUpdate = await readVaultFile(vaultB, "vault-a-update.md");
    expect(pulledUpdate).toBe("# From A\n");
  });
});
