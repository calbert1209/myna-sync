import crypto from "node:crypto";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  openMynaSyncSettingsTab,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function openActivityModalViaCommand(): Promise<void> {
  await browser.execute(() => {
    const app = (window as any).app;
    app.commands.executeCommandById("myna-sync:view-sync-activity-log");
  });

  await browser.waitUntil(
    async () => {
      return await browser.execute(() => {
        const modal = document.querySelector(
          ".modal-container .myna-sync-activity-modal"
        );
        if (!modal) return false;
        return Boolean(
          modal.querySelector(".myna-sync-activity-entry") ||
            modal.querySelector(".myna-sync-activity-empty")
        );
      });
    },
    {
      timeout: 15000,
      timeoutMsg: "SyncActivityModal did not open",
    }
  );
}

describe("In-App Sync Activity Log Modal (#17 / #38)", () => {
  const tempVaults: string[] = [];

  const trackVault = (dir: string): string => {
    tempVaults.push(dir);
    return dir;
  };

  afterEach(async () => {
    await closeSettingsModal();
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

  it("Case 1, 2 & 3: records sync runs, redacts secrets on diagnostic copy, supports header Sync Now, and clears on cache reset", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("activity-vault");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("activity-a"));
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: "e2e-activity-secret-password",
    });

    await writeVaultFile(vaultA, "activity-note.md", "# Activity Note\n");
    await triggerSyncAndWait();

    // Case 1: Open SyncActivityModal and inspect top success entry
    await openActivityModalViaCommand();

    const firstCard = await browser.execute(() => {
      const card = document.querySelector<HTMLElement>(
        ".modal-container .myna-sync-activity-entry"
      );
      if (!card) return null;
      const details = card.querySelector<HTMLDetailsElement>(
        ".myna-sync-activity-details"
      );
      if (details) details.open = true;
      return {
        status: card.dataset.status ?? "",
        text: card.textContent ?? "",
      };
    });

    expect(firstCard).not.toBeNull();
    expect(firstCard?.status).toBe("success");
    expect(firstCard?.text).toContain("manual");
    expect(firstCard?.text).toContain("activity-note.md");

    // Close modal
    await browser.execute(() => {
      document
        .querySelector<HTMLElement>(".modal-container .modal-close-button")
        ?.click();
    });

    // Case 2: Configure invalid token, trigger failing sync, verify redaction
    const leakedToken = "ms1.secret.should_not_leak";
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token: leakedToken,
      vaultId,
      password: "e2e-activity-secret-password",
    });

    await triggerSyncAndWait({ allowFailure: true });
    await openActivityModalViaCommand();

    // Click "Copy Diagnostic Summary" and read the exact copied diagnostic string
    await browser.execute(() => {
      const card = document.querySelector<HTMLElement>(
        '.modal-container .myna-sync-activity-entry[data-status="failed"]'
      );
      if (!card) throw new Error("Failed activity entry not found");
      const details = card.querySelector<HTMLDetailsElement>(
        ".myna-sync-activity-details"
      );
      if (details) details.open = true;
      const copyBtn = card.querySelector<HTMLButtonElement>(
        ".myna-sync-activity-copy-btn"
      );
      copyBtn?.click();
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '.modal-container .myna-sync-activity-entry[data-status="failed"] .myna-sync-activity-copy-btn'
          );
          return btn?.dataset.copied === "true";
        });
      },
      { timeout: 10000, timeoutMsg: "Copy diagnostic summary did not complete" }
    );

    const copiedDiagnostic = await browser.execute(() => {
      const card = document.querySelector<HTMLElement>(
        '.modal-container .myna-sync-activity-entry[data-status="failed"]'
      );
      const btn = card?.querySelector<HTMLButtonElement>(
        ".myna-sync-activity-copy-btn"
      );
      return {
        status: card?.dataset.status ?? "",
        cardText: card?.textContent ?? "",
        captured: btn?.dataset.lastDiagnostic ?? "",
      };
    });

    expect(copiedDiagnostic).not.toBeNull();
    expect(copiedDiagnostic?.status).toBe("failed");
    expect(copiedDiagnostic?.captured).toContain("Status: failed");
    expect(copiedDiagnostic?.captured).not.toContain(leakedToken);
    expect(copiedDiagnostic?.captured).not.toContain(
      "e2e-activity-secret-password"
    );
    expect(copiedDiagnostic?.captured).not.toMatch(
      /Authorization:\s*Bearer\s+ms1/i
    );

    // Case 3: Restore valid credentials and click "Sync Now" in SyncActivityModal
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: "e2e-activity-secret-password",
    });

    await browser.execute(() => {
      const btn = document.querySelector<HTMLButtonElement>(
        ".modal-container .myna-sync-activity-sync-btn"
      );
      btn?.click();
    });

    await browser.waitUntil(
      async () => {
        return await browser.execute(() => {
          const topCard = document.querySelector<HTMLElement>(
            ".modal-container .myna-sync-activity-entry"
          );
          return topCard?.dataset.status === "success";
        });
      },
      {
        timeout: 30000,
        timeoutMsg: "New success entry did not appear after clicking Sync Now",
      }
    );

    await browser.execute(() => {
      document
        .querySelector<HTMLElement>(".modal-container .modal-close-button")
        ?.click();
    });

    // Clear local databases via Reset Local Internal Cache/Databases in Settings
    await openMynaSyncSettingsTab();
    await browser.execute(async () => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      for (const details of Array.from(
        root.querySelectorAll<HTMLDetailsElement>("details")
      )) {
        details.open = true;
      }
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const resetItem = items.find((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("reset")
      );
      const btn = resetItem?.querySelector<HTMLButtonElement>("button");
      if (!btn) {
        throw new Error("Reset cache button not found in Debug settings");
      }
      btn.click();
    });

    // Wait briefly for destroyDBs() + unload, then switchToVault to reload plugin & verify empty
    await browser.pause(1000);
    await switchToVault(vaultA);
    await openActivityModalViaCommand();

    const emptyAfterReset = await browser.execute(() => {
      return (
        document.querySelector(".modal-container .myna-sync-activity-empty")
          ?.textContent ?? ""
      );
    });
    expect(emptyAfterReset).toContain("No sync activity recorded yet");
  });
});
