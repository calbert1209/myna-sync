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

describe("Vault Storage Usage Stats & Rename (#23 / #47)", () => {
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

  it("Case 1, 2 & 3: displays async vault stats, renames with 409 handling, and deletes with typed confirmation + local cleanup", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("stats-vault");
    const existingVaultId = uniqueId("existing-vault");
    const renamedVaultId = uniqueId("renamed-vault-e2e");
    await ensureRemoteVault(endpointUrl, token, vaultId);
    await ensureRemoteVault(endpointUrl, token, existingVaultId);

    const vaultA = trackVault(createTempVault("stats-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultA, "one.md", "A".repeat(100));
    await writeVaultFile(vaultA, "two.md", "B".repeat(200));
    await writeVaultFile(vaultA, "sub/three.md", "C".repeat(300));
    await triggerSyncAndWait();

    // Case 1: Open Settings and verify async usage stats
    await openMynaSyncSettingsTab();
    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const app = (window as any).app;
          const root: ParentNode =
            app?.setting?.activeTab?.containerEl ?? document;
          const text =
            root.querySelector(".myna-sync-vault-stats")?.textContent ?? "";
          return text.includes("3 files") && text.includes("600 B");
        });
      },
      {
        timeout: 10000,
        timeoutMsg: "Expected async vault stats '3 files • 600 B' in Settings",
      }
    );

    // Case 2: Open Manage Vault modal -> test 409 Conflict on existingVaultId
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const btn = Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Manage Vault"
      );
      if (!btn) throw new Error("Manage Vault button not found");
      btn.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          return docs.some((doc) =>
            Boolean(doc.querySelector(".myna-sync-manage-vault-modal"))
          );
        }),
      { timeout: 5000, timeoutMsg: "Manage Vault modal did not open" }
    );

    await browser.execute((targetId: string) => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      const modal = docs
        .map((doc) => doc.querySelector(".myna-sync-manage-vault-modal"))
        .find(Boolean);
      const inputs = modal?.querySelectorAll("input") ?? [];
      const renameInput = inputs[0] as HTMLInputElement | undefined;
      if (!renameInput) throw new Error("Rename input not found");
      renameInput.value = targetId;
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
      const renameBtn = Array.from(
        modal?.querySelectorAll("button") ?? []
      ).find((b) => b.textContent?.trim() === "Rename");
      renameBtn?.click();
    }, existingVaultId);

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
          const modal = docs
            .map((doc) => doc.querySelector(".myna-sync-manage-vault-modal"))
            .find(Boolean);
          const errText =
            modal?.querySelector(".myna-sync-modal-error")?.textContent ?? "";
          return errText.includes("409") || errText.includes("already exists");
        });
      },
      {
        timeout: 10000,
        timeoutMsg: "Expected 409 Conflict error in Manage Vault modal",
      }
    );

    // Verify vaultId was not altered and original objects remain
    expect(
      (readPluginDataJson(vaultA).remote as { vaultId?: string }).vaultId
    ).toBe(vaultId);

    // Rename to unused renamedVaultId
    await browser.execute((targetId: string) => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      const modal = docs
        .map((doc) => doc.querySelector(".myna-sync-manage-vault-modal"))
        .find(Boolean);
      const inputs = modal?.querySelectorAll("input") ?? [];
      const renameInput = inputs[0] as HTMLInputElement | undefined;
      if (!renameInput) throw new Error("Rename input not found");
      renameInput.value = targetId;
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
      const renameBtn = Array.from(
        modal?.querySelectorAll("button") ?? []
      ).find((b) => b.textContent?.trim() === "Rename");
      renameBtn?.click();
    }, renamedVaultId);

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          return !docs.some((doc) =>
            Boolean(doc.querySelector(".myna-sync-manage-vault-modal"))
          );
        }),
      {
        timeout: 10000,
        timeoutMsg: "Manage Vault modal did not close after rename",
      }
    );

    expect(
      (readPluginDataJson(vaultA).remote as { vaultId?: string }).vaultId
    ).toBe(renamedVaultId);

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const app = (window as any).app;
          const root: ParentNode =
            app?.setting?.activeTab?.containerEl ?? document;
          const text =
            root.querySelector(".myna-sync-vault-stats")?.textContent ?? "";
          return text.includes("3 files") && text.includes("600 B");
        });
      },
      { timeout: 10000, timeoutMsg: "Renamed vault stats did not refresh" }
    );

    await closeSettingsModal();

    // Sync a 4th note against renamedVaultId
    await writeVaultFile(vaultA, "four.md", "D".repeat(400));
    await triggerSyncAndWait();
    const objsAfterRename = await listRemoteObjects(
      endpointUrl,
      token,
      renamedVaultId
    );
    expect(objsAfterRename.length).toBe(4);

    // Case 3: Open Manage Vault -> Delete with typed confirmation
    await openMynaSyncSettingsTab();
    await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      const btn = Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Manage Vault"
      );
      btn?.click();
    });
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          return docs.some((doc) =>
            Boolean(doc.querySelector(".myna-sync-manage-vault-modal"))
          );
        }),
      { timeout: 5000 }
    );

    // Delete button must be disabled when empty or mismatched
    const disabledWhenWrong = await browser.execute(() => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      const modal = docs
        .map((doc) => doc.querySelector(".myna-sync-manage-vault-modal"))
        .find(Boolean);
      const inputs = modal?.querySelectorAll("input") ?? [];
      const confirmInput = inputs[1] as HTMLInputElement | undefined;
      const deleteBtn = Array.from(
        modal?.querySelectorAll("button") ?? []
      ).find((b) => b.textContent?.trim() === "Delete Vault") as
        | HTMLButtonElement
        | undefined;
      const initialDisabled = Boolean(deleteBtn?.disabled);
      if (confirmInput) {
        confirmInput.value = "wrong-vault-name";
        confirmInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const mismatchDisabled = Boolean(deleteBtn?.disabled);
      return initialDisabled && mismatchDisabled;
    });
    expect(disabledWhenWrong).toBe(true);

    // Type exact renamedVaultId and confirm deletion
    await browser.execute((targetId: string) => {
      const app = (window as any).app;
      const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
        | Document
        | undefined;
      const docs =
        settingsDoc && settingsDoc !== document
          ? [settingsDoc, document]
          : [document];
      const modal = docs
        .map((doc) => doc.querySelector(".myna-sync-manage-vault-modal"))
        .find(Boolean);
      const inputs = modal?.querySelectorAll("input") ?? [];
      const confirmInput = inputs[1] as HTMLInputElement | undefined;
      const deleteBtn = Array.from(
        modal?.querySelectorAll("button") ?? []
      ).find((b) => b.textContent?.trim() === "Delete Vault") as
        | HTMLButtonElement
        | undefined;
      if (!confirmInput || !deleteBtn) {
        throw new Error("Delete confirmation controls not found");
      }
      confirmInput.value = targetId;
      confirmInput.dispatchEvent(new Event("input", { bubbles: true }));
      deleteBtn.click();
    }, renamedVaultId);

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const settingsDoc = app?.setting?.activeTab?.containerEl
            ?.ownerDocument as Document | undefined;
          const docs =
            settingsDoc && settingsDoc !== document
              ? [settingsDoc, document]
              : [document];
          return !docs.some((doc) =>
            Boolean(doc.querySelector(".myna-sync-manage-vault-modal"))
          );
        }),
      {
        timeout: 10000,
        timeoutMsg: "Manage Vault modal did not close after delete",
      }
    );

    // Verify remote vault is gone, local vaultId is cleared, and prevSync is purged
    const vaultsRes = await fetch(`${endpointUrl}/v1/vaults`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const vaultsJson = (await vaultsRes.json()) as {
      vaults: Array<{ id: string }>;
    };
    expect(vaultsJson.vaults.some((v) => v.id === renamedVaultId)).toBe(false);

    expect(
      (readPluginDataJson(vaultA).remote as { vaultId?: string }).vaultId
    ).toBe("");

    const prevSyncCount = await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      const keys = await plugin.db.prevSyncRecordsTbl.keys();
      return keys.length;
    });
    expect(prevSyncCount).toBe(0);
  });
});
