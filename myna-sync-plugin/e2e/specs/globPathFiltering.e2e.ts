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
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function openAdvancedSectionInSettings(): Promise<void> {
  await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    for (const details of Array.from(
      root.querySelectorAll<HTMLDetailsElement>("details")
    )) {
      details.open = true;
    }
  });
}

describe("Glob Path Filtering & Live Validation (#19 / #39)", () => {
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

  it("Case 1: filters with .gitignore-style globs, previews matched vs kept in Settings, and preserves Unicode paths", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("glob-vault");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("glob-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultA, "keep.md", "# Keep\n");
    await writeVaultFile(vaultA, "drafts/wip.md", "# WIP\n");
    await writeVaultFile(vaultA, "notes/日本語.md", "# Unicode\n");
    await writeVaultFile(vaultA, "Archive/old.md", "# Old\n");

    await openMynaSyncSettingsTab();
    await openAdvancedSectionInSettings();

    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const textarea = root.querySelector<HTMLTextAreaElement>(
        ".ignorepaths-textarea"
      );
      if (!textarea) throw new Error("ignorepaths-textarea not found");
      textarea.value = "drafts/**\nArchive/*.md";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await browser.pause(150);

    // Click "Test against vault"
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const testItem = items.find((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("test against vault")
      );
      const btn = testItem?.querySelector<HTMLButtonElement>("button");
      if (!btn) throw new Error("Test against vault button not found");
      btn.click();
    });

    const previewText = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      return (
        root.querySelector(".myna-sync-pattern-preview")?.textContent ?? ""
      );
    });

    expect(previewText).toContain("Matched (excluded): 2");
    expect(previewText).toContain("drafts/wip.md");
    expect(previewText).toContain("Archive/old.md");
    expect(previewText).toContain("keep.md");
    expect(previewText).toContain("notes/日本語.md");

    await closeSettingsModal();
    await triggerSyncAndWait();

    const remoteKeys = (
      await listRemoteObjects(endpointUrl, token, vaultId)
    ).map((o) => o.key);
    expect(remoteKeys).toContain("keep.md");
    expect(remoteKeys).toContain("notes/日本語.md");
    expect(remoteKeys).not.toContain("drafts/wip.md");
    expect(remoteKeys).not.toContain("Archive/old.md");
  });

  it("Case 2: preserves legacy regex mode on upgrade when ignorePaths is non-empty without pathFilterSyntax", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("legacy-regex");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultLegacy = trackVault(
      createTempVault("glob-legacy", {
        ignorePaths: ["^Archive/.*"],
      })
    );
    await switchToVault(vaultLegacy);
    await configureVaultPlugin(vaultLegacy, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultLegacy, "keep.md", "# Keep\n");
    await writeVaultFile(vaultLegacy, "Archive/old.md", "# Old\n");

    await openMynaSyncSettingsTab();
    await openAdvancedSectionInSettings();

    const legacyUi = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const hint =
        root.querySelector(".myna-sync-legacy-syntax-hint")?.textContent ?? "";
      const plugin = app?.plugins?.getPlugin("myna-sync");
      return {
        hint,
        syntax: plugin?.settings?.pathFilterSyntax ?? "",
      };
    });

    expect(legacyUi.syntax).toBe("regex");
    expect(legacyUi.hint).toContain("Legacy regex mode is active");

    await closeSettingsModal();
    await triggerSyncAndWait();

    const remoteKeys = (
      await listRemoteObjects(endpointUrl, token, vaultId)
    ).map((o) => o.key);
    expect(remoteKeys).toContain("keep.md");
    expect(remoteKeys).not.toContain("Archive/old.md");
  });

  it("Case 3: shows inline validation error for malformed pattern without crashing auto sync", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("invalid-pattern");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultBad = trackVault(createTempVault("glob-bad"));
    await switchToVault(vaultBad);
    await configureVaultPlugin(vaultBad, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultBad, "safe.md", "# Safe\n");

    await openMynaSyncSettingsTab();
    await openAdvancedSectionInSettings();

    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const textarea = root.querySelector<HTMLTextAreaElement>(
        ".ignorepaths-textarea"
      );
      if (!textarea) throw new Error("ignorepaths-textarea not found");
      textarea.value = "[unclosed";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const app = (window as any).app;
          const root: ParentNode =
            app?.setting?.activeTab?.containerEl ?? document;
          const valEl = root.querySelector(".myna-sync-pattern-validation");
          return Boolean(valEl?.classList.contains("is-error"));
        });
      },
      {
        timeout: 5000,
        timeoutMsg: "Inline validation error did not appear",
      }
    );

    const errText = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      return (
        root.querySelector(".myna-sync-pattern-validation")?.textContent ?? ""
      );
    });
    expect(errText).toContain("Line 1");

    await closeSettingsModal();

    // Trigger background auto sync and ensure it does not throw
    await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      await plugin.syncRun("auto");
    });

    const remoteKeys = (
      await listRemoteObjects(endpointUrl, token, vaultId)
    ).map((o) => o.key);
    expect(remoteKeys).toContain("safe.md");
  });
});
