import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

describe("Selective .obsidian/ Configuration, Bookmarks & Plugin Sync (#25 / #49)", () => {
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

  it("Case 1 & 2: defaults all config sync categories off, and syncs only enabled categories via vault.adapter", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("config-sync-cat");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("cfg-a"));
    const vaultB = trackVault(createTempVault("cfg-b"));

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, { endpointUrl, token, vaultId });

    // Seed .obsidian/ files and a normal note
    await writeVaultFile(vaultA, "note.md", "# Normal Note\n");
    await writeVaultFile(
      vaultA,
      ".obsidian/bookmarks.json",
      '{"items":[{"type":"file","path":"note.md"}]}'
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/appearance.json",
      '{"theme":"obsidian"}'
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/snippets/accent.css",
      "body { color: red; }"
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/hotkeys.json",
      '{"editor:save":{}}'
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/community-plugins.json",
      '["sample-plugin"]'
    );

    // Case 1: Default off -> no .obsidian/ files upload
    await triggerSyncAndWait();
    const remoteDefaultOff = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteDefaultOff.map((o) => o.key)).toEqual(["note.md"]);

    // Open Settings -> Vault Configuration Sync section -> verify defaults and enable Bookmarks + Appearance
    await openMynaSyncSettingsTab();
    const uiState = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const summaries = Array.from(
        root.querySelectorAll<HTMLElement>(".myna-sync-collapsible-summary")
      );
      const cfgSummary = summaries.find((s) =>
        (s.textContent ?? "").includes("Vault Configuration Sync")
      );
      const details = cfgSummary?.closest("details");
      if (details && !details.open) {
        details.open = true;
      }
      const items = Array.from(
        details?.querySelectorAll<HTMLElement>(".setting-item") ?? []
      );
      const names = items.map(
        (i) => i.querySelector(".setting-item-name")?.textContent?.trim() ?? ""
      );
      const allOff = items.every(
        (i) =>
          !i
            .querySelector(".checkbox-container")
            ?.classList.contains("is-enabled")
      );
      const hasReloadNote = (details?.textContent ?? "").includes(
        "Obsidian reload"
      );

      // Enable Appearance & Themes and Bookmarks
      for (const targetName of ["Appearance & Themes", "Bookmarks"]) {
        const item = items.find(
          (i) =>
            i.querySelector(".setting-item-name")?.textContent?.trim() ===
            targetName
        );
        const toggle = item?.querySelector<HTMLElement>(".checkbox-container");
        toggle?.click();
      }

      return { names, allOff, hasReloadNote };
    });

    expect(uiState.allOff).toBe(true);
    expect(uiState.hasReloadNote).toBe(true);
    expect(uiState.names).toEqual([
      "Appearance & Themes",
      "Hotkeys & Core Settings",
      "Bookmarks",
      "Community Plugins",
    ]);

    await browser.pause(150);
    await closeSettingsModal();

    const savedCfg = readPluginDataJson(vaultA).configSync as Record<
      string,
      boolean
    >;
    expect(savedCfg.appearanceAndThemes).toBe(true);
    expect(savedCfg.bookmarks).toBe(true);
    expect(savedCfg.hotkeysAndCoreSettings).toBe(false);
    expect(savedCfg.communityPlugins).toBe(false);

    // Case 2: Sync Vault A, then switch to Vault B with same categories enabled and sync
    await triggerSyncAndWait();
    const remoteAfterCat = await listRemoteObjects(endpointUrl, token, vaultId);
    const remoteKeys = remoteAfterCat.map((o) => o.key).sort();
    expect(remoteKeys).toContain(".obsidian/bookmarks.json");
    expect(remoteKeys).toContain(".obsidian/appearance.json");
    expect(remoteKeys).toContain(".obsidian/snippets/accent.css");
    expect(remoteKeys).not.toContain(".obsidian/hotkeys.json");
    expect(remoteKeys).not.toContain(".obsidian/community-plugins.json");

    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, { endpointUrl, token, vaultId });
    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      if (await app.vault.adapter.exists(".obsidian/appearance.json")) {
        await app.vault.adapter.remove(".obsidian/appearance.json");
      }
      plugin.settings.configSync = {
        appearanceAndThemes: true,
        hotkeysAndCoreSettings: false,
        bookmarks: true,
        communityPlugins: false,
      };
      await plugin.saveSettings();
    });
    await triggerSyncAndWait();

    expect(readVaultFile(vaultB, ".obsidian/bookmarks.json")).toBe(
      '{"items":[{"type":"file","path":"note.md"}]}'
    );
    expect(fs.existsSync(path.join(vaultB, ".obsidian/appearance.json"))).toBe(
      true
    );
    expect(readVaultFile(vaultB, ".obsidian/snippets/accent.css")).toBe(
      "body { color: red; }"
    );
    expect(fs.existsSync(path.join(vaultB, ".obsidian/hotkeys.json"))).toBe(
      false
    );
  });

  it("Case 3 & 4: hard-excludes myna-sync/data.json, workspace*.json, logs, and honors custom configDir", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("config-sync-excl");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("cfg-excl-a"));
    const vaultB = trackVault(
      createTempVault("cfg-excl-b", {
        autoRunEveryMilliseconds: 300000,
      })
    );

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, { endpointUrl, token, vaultId });
    await browser.execute(async () => {
      const plugin = (window as any).app.plugins.getPlugin("myna-sync");
      plugin.settings.configSync = {
        appearanceAndThemes: false,
        hotkeysAndCoreSettings: false,
        bookmarks: false,
        communityPlugins: true,
      };
      await plugin.saveSettings();
    });

    await writeVaultFile(vaultA, "keep.md", "# Keep\n");
    await writeVaultFile(
      vaultA,
      ".obsidian/community-plugins.json",
      '["sample-plugin"]'
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/plugins/sample-plugin/data.json",
      '{"enabled":true}'
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/plugins/sample-plugin/main.js",
      "console.log('hi');"
    );
    await writeVaultFile(
      vaultA,
      ".obsidian/plugins/sample-plugin/debug.log",
      "ignored log"
    );
    await writeVaultFile(vaultA, ".obsidian/plugins/myna-sync/.gitignore", "*");
    await writeVaultFile(vaultA, ".obsidian/workspace.json", '{"main":{}}');
    await writeVaultFile(
      vaultA,
      ".obsidian/workspace-mobile.json",
      '{"mobile":{}}'
    );

    await triggerSyncAndWait();

    const remoteObjs = await listRemoteObjects(endpointUrl, token, vaultId);
    const remoteKeys = remoteObjs.map((o) => o.key);
    expect(remoteKeys).toContain(".obsidian/community-plugins.json");
    expect(remoteKeys).toContain(".obsidian/plugins/sample-plugin/data.json");
    expect(remoteKeys).toContain(".obsidian/plugins/sample-plugin/main.js");
    expect(remoteKeys).not.toContain(".obsidian/plugins/myna-sync/data.json");
    expect(remoteKeys).not.toContain(".obsidian/plugins/myna-sync/.gitignore");
    expect(remoteKeys).not.toContain(".obsidian/workspace.json");
    expect(remoteKeys).not.toContain(".obsidian/workspace-mobile.json");
    expect(remoteKeys).not.toContain(
      ".obsidian/plugins/sample-plugin/debug.log"
    );

    // Switch to Vault B -> verify sample-plugin syncs and Vault B's myna-sync/data.json is untouched
    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, { endpointUrl, token, vaultId });
    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      if (await app.vault.adapter.exists(".obsidian/community-plugins.json")) {
        await app.vault.adapter.remove(".obsidian/community-plugins.json");
      }
      plugin.settings.autoRunEveryMilliseconds = 300000;
      plugin.settings.configSync = {
        appearanceAndThemes: false,
        hotkeysAndCoreSettings: false,
        bookmarks: false,
        communityPlugins: true,
      };
      await plugin.saveSettings();
    });
    await triggerSyncAndWait();

    expect(
      fs.existsSync(path.join(vaultB, ".obsidian/community-plugins.json"))
    ).toBe(true);
    expect(
      readVaultFile(vaultB, ".obsidian/plugins/sample-plugin/data.json")
    ).toBe('{"enabled":true}');
    expect(
      readVaultFile(vaultB, ".obsidian/plugins/sample-plugin/main.js")
    ).toBe("console.log('hi');");
    expect(readPluginDataJson(vaultB).autoRunEveryMilliseconds).toBe(300000);

    // Case 4: Custom configDir (.obsidian-mobile)
    const customVaultId = uniqueId("config-sync-customdir");
    await ensureRemoteVault(endpointUrl, token, customVaultId);
    await writeVaultFile(
      vaultB,
      ".obsidian-mobile/bookmarks.json",
      '{"items":[{"type":"file","path":"keep.md"}]}'
    );
    await writeVaultFile(
      vaultB,
      ".obsidian-mobile/plugins/myna-sync/data.json",
      '{"secret":"never-sync"}'
    );
    await browser.execute(async (nextVaultId: string) => {
      const app = (window as any).app;
      const plugin = app.plugins.getPlugin("myna-sync");
      app.vault.configDir = ".obsidian-mobile";
      plugin.settings.remote.vaultId = nextVaultId;
      plugin.settings.configSync = {
        appearanceAndThemes: false,
        hotkeysAndCoreSettings: false,
        bookmarks: true,
        communityPlugins: true,
      };
      await plugin.saveSettings();
    }, customVaultId);

    await triggerSyncAndWait();
    const customRemote = await listRemoteObjects(
      endpointUrl,
      token,
      customVaultId
    );
    const customKeys = customRemote.map((o) => o.key);
    expect(customKeys).toContain(".obsidian-mobile/bookmarks.json");
    expect(customKeys).not.toContain(
      ".obsidian-mobile/plugins/myna-sync/data.json"
    );
  });
});
