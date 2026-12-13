import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser, expect } from "@wdio/globals";
import {
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  listRemoteObjects,
  removeTempVault,
  switchToVault,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function runDryRunAndWaitForModal(): Promise<void> {
  await browser.execute(() => {
    const app = (window as any).app;
    app.commands.executeCommandById("myna-sync:start-sync-dry-run");
  });

  await browser.waitUntil(
    async () => {
      return await browser.execute(() => {
        return Boolean(
          document.querySelector(".modal-container .myna-sync-preview-modal")
        );
      });
    },
    {
      timeout: 30000,
      timeoutMsg: "SyncPreviewModal did not open after start-sync-dry-run",
    }
  );
}

async function clickModalButton(label: string): Promise<void> {
  const clicked = await browser.execute((targetLabel: string) => {
    const modal = document.querySelector(
      ".modal-container .myna-sync-preview-modal"
    );
    if (!modal) return false;
    const buttons = Array.from(
      modal.querySelectorAll<HTMLButtonElement>("button")
    );
    const btn = buttons.find(
      (b) => (b.textContent ?? "").trim() === targetLabel
    );
    if (!btn) return false;
    btn.click();
    return true;
  }, label);
  if (!clicked) {
    throw new Error(`Modal button "${label}" not found`);
  }
}

describe("Interactive Dry-Run Preview Modal (#16 / #37)", () => {
  const tempVaults: string[] = [];

  const trackVault = (dir: string): string => {
    tempVaults.push(dir);
    return dir;
  };

  afterEach(async () => {
    await browser.execute(() => {
      for (const btn of Array.from(
        document.querySelectorAll<HTMLElement>(".modal-close-button")
      )) {
        btn.click();
      }
    });
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1 & 2: groups pending changes, avoids vault/localdb mutation on Close, supports Sync Now, empty state, and declutters Command Palette", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("preview-vault");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("preview-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(
      vaultA,
      "local-new.md",
      "# Local New\nHello preview\n"
    );

    const beforeSyncTime = await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      if (!plugin) return null;
      const rows = await plugin.db?.lastSuccessSyncTimeTbl?.toArray();
      return {
        mem: plugin.lastSyncSuccessTime ?? null,
        dbCount: rows?.length ?? 0,
      };
    });

    await runDryRunAndWaitForModal();

    const modalInfo = await browser.execute(() => {
      const modal = document.querySelector(
        ".modal-container .myna-sync-preview-modal"
      );
      if (!modal) return null;
      const text = modal.textContent ?? "";
      const sections = Array.from(
        modal.querySelectorAll<HTMLElement>(".myna-sync-preview-section")
      ).map((el) => ({
        category: el.dataset.category ?? "",
        text: el.textContent ?? "",
      }));
      return { text, sections };
    });

    expect(modalInfo).not.toBeNull();
    expect(modalInfo?.text).toContain("Upload");
    expect(modalInfo?.text).toContain("Download");
    expect(modalInfo?.text).toContain("Delete Local");
    expect(modalInfo?.text).toContain("Delete Remote");
    expect(modalInfo?.text).toContain("Conflict");
    expect(modalInfo?.text).toContain("Skipped");

    const uploadSection = modalInfo?.sections.find(
      (s) => s.category === "uploads"
    );
    expect(uploadSection?.text).toContain("local-new.md");

    await clickModalButton("Close");

    await browser.waitUntil(
      async () => {
        return await browser.execute(
          () =>
            !document.querySelector(".modal-container .myna-sync-preview-modal")
        );
      },
      { timeout: 10000 }
    );

    const remoteBeforeSync = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteBeforeSync.some((o) => o.key === "local-new.md")).toBe(false);
    expect(fs.existsSync(path.join(vaultA, "_debug_remotely_save"))).toBe(
      false
    );
    expect(fs.existsSync(path.join(vaultA, "_debug_myna_sync"))).toBe(false);

    const afterCloseSyncTime = await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
      if (!plugin) return null;
      const rows = await plugin.db?.lastSuccessSyncTimeTbl?.toArray();
      return {
        mem: plugin.lastSyncSuccessTime ?? null,
        dbCount: rows?.length ?? 0,
      };
    });
    expect(afterCloseSyncTime).toEqual(beforeSyncTime);

    // Re-run dry run and click Sync Now
    await runDryRunAndWaitForModal();
    await clickModalButton("Sync Now");

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        return objs.some((o) => o.key === "local-new.md");
      },
      {
        timeout: 30000,
        timeoutMsg: "local-new.md was not uploaded after clicking Sync Now",
      }
    );

    // Wait for actual sync to finish before Case 2 dry-run
    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const plugin = (window as any).app?.plugins?.getPlugin("myna-sync");
          return plugin && plugin.isSyncing === false;
        });
      },
      { timeout: 30000 }
    );

    // Case 2: Empty State & Command Palette Decluttering
    await runDryRunAndWaitForModal();
    const emptyText = await browser.execute(() => {
      const modal = document.querySelector(
        ".modal-container .myna-sync-preview-modal"
      );
      return modal?.textContent ?? "";
    });
    expect(emptyText).toContain("Everything is already up to date");
    await clickModalButton("Close");

    const registeredCommandIds = await browser.execute(() => {
      const app = (window as any).app;
      return app.commands
        .listCommands()
        .map((c: { id: string }) => c.id) as string[];
    });
    expect(registeredCommandIds).not.toContain(
      "myna-sync:export-sync-plans-1-only-change"
    );
    expect(registeredCommandIds).not.toContain("myna-sync:export-sync-plans-1");
    expect(registeredCommandIds).not.toContain("myna-sync:export-sync-plans-5");
    expect(registeredCommandIds).not.toContain(
      "myna-sync:export-sync-plans-all"
    );
  });

  it("Case 3: truncates large plans at 200 rendered rows per category with 'and N more'", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("preview-large");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultLarge = trackVault(createTempVault("preview-large"));
    await switchToVault(vaultLarge);
    await configureVaultPlugin(vaultLarge, {
      endpointUrl,
      token,
      vaultId,
    });

    for (let i = 0; i < 220; i++) {
      const rel = `batch-${String(i).padStart(3, "0")}.md`;
      await writeVaultFile(vaultLarge, rel, `# Note ${i}\n`);
    }

    await runDryRunAndWaitForModal();

    const truncationInfo = await browser.execute(() => {
      const uploadSection = document.querySelector(
        '.modal-container .myna-sync-preview-section[data-category="uploads"]'
      );
      if (!uploadSection) return null;
      const rows = uploadSection.querySelectorAll(
        ".myna-sync-preview-item"
      ).length;
      const truncatedText =
        uploadSection.querySelector(".myna-sync-preview-truncated")
          ?.textContent ?? "";
      return { rows, truncatedText };
    });

    expect(truncationInfo).not.toBeNull();
    expect(truncationInfo?.rows).toBe(200);
    expect(truncationInfo?.truncatedText).toContain("and 20 more");
  });
});
