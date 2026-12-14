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
  readVaultFile,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

describe("Remote Version History & Soft-Delete Trash (#24 / #48)", () => {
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

  it("Case 1 & 2: archives overwrites/deletes, excludes _history/_trash from sync, and restores from modals", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("history-trash");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("hist-a"));
    const vaultB = trackVault(createTempVault("hist-b"));

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, { endpointUrl, token, vaultId });

    // Version 1, 2, 3
    await writeVaultFile(vaultA, "notes/keep.md", "Keep me");
    await writeVaultFile(vaultA, "notes/roadmap.md", "Version 1");
    await writeVaultFile(
      vaultA,
      "notes/archived-idea.md",
      "Archived Idea Body"
    );
    await triggerSyncAndWait();

    await writeVaultFile(vaultA, "notes/roadmap.md", "Version 2");
    await triggerSyncAndWait();

    await writeVaultFile(vaultA, "notes/roadmap.md", "Version 3");
    await triggerSyncAndWait();

    const remoteObjs = await listRemoteObjects(endpointUrl, token, vaultId);
    expect(remoteObjs.some((o) => o.key.startsWith("_history/"))).toBe(false);
    expect(remoteObjs.some((o) => o.key.startsWith("_trash/"))).toBe(false);
    expect(remoteObjs.map((o) => o.key).sort()).toEqual([
      "notes/archived-idea.md",
      "notes/keep.md",
      "notes/roadmap.md",
    ]);

    // Open notes/roadmap.md in Vault A and invoke View Remote Version History
    await browser.execute(async () => {
      const app = (window as any).app;
      const file = app.vault.getAbstractFileByPath("notes/roadmap.md");
      await app.workspace.getLeaf(false).openFile(file);
      app.commands.executeCommandById("myna-sync:view-remote-version-history");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(
              ".myna-sync-version-history-modal .myna-sync-version-row"
            ).length === 2
        ),
      { timeout: 10000, timeoutMsg: "Expected 2 archived versions in modal" }
    );

    // Preview oldest version ("Version 1") and restore it
    await browser.execute(() => {
      const rows = document.querySelectorAll(
        ".myna-sync-version-history-modal .myna-sync-version-row"
      );
      const oldestRow = rows[rows.length - 1];
      const previewBtn = Array.from(oldestRow.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Preview"
      );
      previewBtn?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            (document.querySelector(
              ".myna-sync-version-history-modal .myna-sync-version-preview"
            )?.textContent ?? "") === "Version 1"
        ),
      { timeout: 10000, timeoutMsg: "Preview did not load 'Version 1'" }
    );

    await browser.execute(() => {
      const rows = document.querySelectorAll(
        ".myna-sync-version-history-modal .myna-sync-version-row"
      );
      const oldestRow = rows[rows.length - 1];
      const restoreBtn = Array.from(oldestRow.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Restore"
      );
      restoreBtn?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => !document.querySelector(".myna-sync-version-history-modal")
        ),
      { timeout: 10000, timeoutMsg: "Version history modal did not close" }
    );

    expect(readVaultFile(vaultA, "notes/roadmap.md")).toBe("Version 1");
    await triggerSyncAndWait();

    // Case 2: Delete notes/archived-idea.md in Vault A and sync
    await browser.execute(async () => {
      const app = (window as any).app;
      const f = app.vault.getAbstractFileByPath("notes/archived-idea.md");
      if (f) {
        await app.vault.delete(f);
      }
    });
    await triggerSyncAndWait();

    // Switch to Vault B, sync, verify Version 1 pulled & archived-idea removed without _trash/
    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, { endpointUrl, token, vaultId });
    await triggerSyncAndWait();

    expect(readVaultFile(vaultB, "notes/roadmap.md")).toBe("Version 1");
    expect(fs.existsSync(path.join(vaultB, "notes/archived-idea.md"))).toBe(
      false
    );
    expect(fs.existsSync(path.join(vaultB, "_trash"))).toBe(false);

    // Open Remote Trash modal in Vault B and restore notes/archived-idea.md
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:open-remote-trash");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const row = document.querySelector(
            ".myna-sync-remote-trash-modal .myna-sync-trash-row"
          );
          return (row?.textContent ?? "").includes("notes/archived-idea.md");
        }),
      {
        timeout: 10000,
        timeoutMsg: "Expected archived-idea.md in Remote Trash",
      }
    );

    await browser.execute(() => {
      const btn = document.querySelector(
        ".myna-sync-remote-trash-modal .myna-sync-trash-row button"
      ) as HTMLButtonElement | null;
      btn?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => !document.querySelector(".myna-sync-remote-trash-modal")
        ),
      { timeout: 10000, timeoutMsg: "Remote Trash modal did not close" }
    );

    // Wait for auto-triggered pull sync to write restored file on disk
    await browser.waitUntil(
      async () => fs.existsSync(path.join(vaultB, "notes/archived-idea.md")),
      {
        timeout: 15000,
        timeoutMsg:
          "Restored archived-idea.md did not appear on disk in Vault B",
      }
    );
    expect(readVaultFile(vaultB, "notes/archived-idea.md")).toBe(
      "Archived Idea Body"
    );
  });

  it("Case 3: handles E2EE version history, trashed filenames, and undecryptable trash entries gracefully", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("e2ee-hist-trash");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("e2ee-hist-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: "e2ee-history-pass",
    });

    await writeVaultFile(vaultA, "keep-e2ee.md", "Keep E2EE");
    await writeVaultFile(vaultA, "secret.md", "Secret v1");
    await writeVaultFile(vaultA, "to-trash.md", "Trashed Secret Body");
    await triggerSyncAndWait();

    await writeVaultFile(vaultA, "secret.md", "Secret v2");
    await triggerSyncAndWait();

    await browser.execute(async () => {
      const app = (window as any).app;
      const f = app.vault.getAbstractFileByPath("to-trash.md");
      if (f) {
        await app.vault.delete(f);
      }
    });
    await triggerSyncAndWait();

    // Seed an undecryptable trash item directly on the server (simulating another password)
    await fetch(
      `${endpointUrl}/v1/vaults/${encodeURIComponent(vaultId)}/objects/content?key=${encodeURIComponent("E2E_UNDECRYPTABLE_DUMMY_KEY")}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
        },
        body: "cipher-bytes",
      }
    );
    await fetch(
      `${endpointUrl}/v1/vaults/${encodeURIComponent(vaultId)}/objects?key=${encodeURIComponent("E2E_UNDECRYPTABLE_DUMMY_KEY")}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      }
    );

    // Verify E2EE Version History decrypts snapshot
    await browser.execute(async () => {
      const app = (window as any).app;
      const file = app.vault.getAbstractFileByPath("secret.md");
      await app.workspace.getLeaf(false).openFile(file);
      app.commands.executeCommandById("myna-sync:view-remote-version-history");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(
              ".myna-sync-version-history-modal .myna-sync-version-row"
            ).length === 1
        ),
      { timeout: 10000, timeoutMsg: "Expected 1 encrypted version snapshot" }
    );

    await browser.execute(() => {
      const previewBtn = Array.from(
        document.querySelectorAll(
          ".myna-sync-version-history-modal .myna-sync-version-row button"
        )
      ).find((b) => b.textContent?.trim() === "Preview") as
        | HTMLButtonElement
        | undefined;
      previewBtn?.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            (document.querySelector(
              ".myna-sync-version-history-modal .myna-sync-version-preview"
            )?.textContent ?? "") === "Secret v1"
        ),
      {
        timeout: 10000,
        timeoutMsg: "Encrypted version preview did not decrypt",
      }
    );

    await browser.execute(() => {
      document
        .querySelector<HTMLElement>(".myna-sync-version-history-modal")
        ?.closest(".modal")
        ?.querySelector<HTMLElement>(".modal-close-button")
        ?.click();
    });

    // Verify E2EE Remote Trash lists both decrypted "to-trash.md" and graceful undecryptable fallback
    await browser.execute(() => {
      const app = (window as any).app;
      app.commands.executeCommandById("myna-sync:open-remote-trash");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const rows = Array.from(
            document.querySelectorAll(
              ".myna-sync-remote-trash-modal .myna-sync-trash-row"
            )
          );
          const texts = rows.map((r) => r.textContent ?? "");
          return (
            texts.some((t) => t.includes("to-trash.md")) &&
            texts.some((t) => t.includes("Undecryptable item"))
          );
        }),
      {
        timeout: 10000,
        timeoutMsg:
          "Expected decrypted to-trash.md and undecryptable fallback in Remote Trash",
      }
    );
  });
});
