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

describe("Idiomatic Settings Controls & One-Click Abort Override Modal (#13 / #35)", () => {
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

  it("renders idiomatic toggle/slider controls and preserves float protectModifyPercentage 12.5", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("controls-float");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(
      createTempVault("controls", { protectModifyPercentage: 12.5 })
    );
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });
    // configureVaultPlugin sets protectModifyPercentage: 100 by default;
    // restore 12.5 to simulate upgrading an existing vault with a float threshold.
    await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.plugins?.["myna-sync"];
      plugin.settings.protectModifyPercentage = 12.5;
      await plugin.saveSettings();
    });

    await openMynaSyncSettingsTab();

    const controls = await browser.execute(() => {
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
      const findByText = (needle: string) =>
        items.find((item) =>
          (item.querySelector(".setting-item-name")?.textContent ?? "")
            .toLowerCase()
            .includes(needle)
        );

      const underscoreItem = findByText("files or folders");
      const protectItems = items.filter((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("modification above percentage")
      );
      const sliderInput = protectItems[0]?.querySelector<HTMLInputElement>(
        'input[type="range"]'
      );

      return {
        underscoreHasToggle: Boolean(
          underscoreItem?.querySelector(".checkbox-container")
        ),
        underscoreHasSelect: Boolean(underscoreItem?.querySelector("select")),
        protectCount: protectItems.length,
        protectHasSlider: Boolean(sliderInput),
        protectSliderValue: sliderInput?.value ?? "",
        protectDesc:
          protectItems[0]?.querySelector(".setting-item-description")
            ?.textContent ?? "",
      };
    });

    expect(controls.underscoreHasToggle).toBe(true);
    expect(controls.underscoreHasSelect).toBe(false);
    expect(controls.protectCount).toBe(1);
    expect(controls.protectHasSlider).toBe(true);
    expect(Number.parseFloat(controls.protectSliderValue)).toBeCloseTo(12.5, 1);
    expect(controls.protectDesc).toContain("12.5%");

    await closeSettingsModal();

    const dataJson = readPluginDataJson(vaultDir);
    expect(dataJson.protectModifyPercentage).toBe(12.5);
  });

  it("opens ProtectModifyAbortModal on manual sync, supports Cancel and Allow Once & Sync Now, and keeps auto sync non-modal", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("protect-modal");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("protect-modal-1"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    for (let i = 1; i <= 5; i++) {
      await writeVaultFile(vaultDir, `N${i}.md`, `# Note ${i}\n`);
    }

    const initialSync = await triggerSyncAndWait();
    expect(initialSync.lastSuccessTs).not.toBeNull();
    expect((await listRemoteObjects(endpointUrl, token, vaultId)).length).toBe(
      5
    );

    // Lower threshold to 20% and delete 3 of 5 notes (60% > 20%).
    await browser.execute(async () => {
      const plugin = (window as any).app?.plugins?.plugins?.["myna-sync"];
      plugin.settings.protectModifyPercentage = 20;
      await plugin.saveSettings();
    });

    await browser.execute(async () => {
      const app = (window as any).app;
      const plugin = app?.plugins?.plugins?.["myna-sync"];
      plugin.settings.protectModifyPercentage = 20;
      await plugin.saveSettings();
      for (const name of ["N1.md", "N2.md", "N3.md"]) {
        const file = app.vault.getAbstractFileByPath(name);
        if (file) {
          await app.vault.delete(file);
        }
      }
    });

    // Trigger manual sync -> ProtectModifyAbortModal should open.
    await browser.execute(() => {
      (window as any).app.commands.executeCommandById("myna-sync:start-sync");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".modal-container .modal-content")
              .length > 0
        ),
      {
        timeout: 15000,
        interval: 250,
        timeoutMsg: "Expected ProtectModifyAbortModal to open on manual sync",
      }
    );

    const modalText: string = await browser.execute(
      () =>
        document
          .querySelector<HTMLElement>(".modal-container .modal-content")
          ?.textContent?.trim() ?? ""
    );
    expect(modalText).toContain("3 / 5 files");
    expect(modalText).toContain("60.0%");

    // Click Cancel -> remote still has all 5 notes.
    await browser.execute(() => {
      const btns = Array.from(
        document.querySelectorAll<HTMLButtonElement>(".modal-container button")
      );
      const cancelBtn = btns.find((b) =>
        (b.textContent ?? "").toLowerCase().includes("cancel")
      );
      if (!cancelBtn) {
        throw new Error("Cancel button not found in ProtectModifyAbortModal");
      }
      cancelBtn.click();
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelectorAll(".modal-container").length === 0
        ),
      { timeout: 5000 }
    );
    expect((await listRemoteObjects(endpointUrl, token, vaultId)).length).toBe(
      5
    );

    // Re-trigger manual sync and click "Allow Once & Sync Now".
    await browser.execute(() => {
      (window as any).app.commands.executeCommandById("myna-sync:start-sync");
    });

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".modal-container .modal-content")
              .length > 0
        ),
      {
        timeout: 15000,
        interval: 250,
        timeoutMsg:
          "Expected ProtectModifyAbortModal to open on 2nd manual sync",
      }
    );

    await browser.execute(() => {
      const btns = Array.from(
        document.querySelectorAll<HTMLButtonElement>(".modal-container button")
      );
      const allowBtn = btns.find((b) =>
        (b.textContent ?? "").toLowerCase().includes("allow once")
      );
      if (!allowBtn) {
        throw new Error(
          "Allow Once & Sync Now button not found in ProtectModifyAbortModal"
        );
      }
      allowBtn.click();
    });

    const isRemoteMetadataFile = (key: string): boolean =>
      key === "_remotely-save-metadata-on-remote.json" ||
      key === "_remotely-save-metadata-on-remote.bin";

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        const noteObjs = objs.filter((o) => !isRemoteMetadataFile(o.key));
        const syncing = await browser.execute(
          () => (window as any).app?.plugins?.plugins?.["myna-sync"]?.isSyncing
        );
        return noteObjs.length === 2 && !syncing;
      },
      {
        timeout: 20000,
        interval: 300,
        timeoutMsg: "Expected Allow Once & Sync Now to delete the 3 notes",
      }
    );

    // Verify protectModifyPercentage: 20 was NOT mutated in data.json.
    const dataAfterOverride = readPluginDataJson(vaultDir);
    expect(dataAfterOverride.protectModifyPercentage).toBe(20);

    // Case 3: Background auto sync must abort with Notice and NEVER open modal.
    // Modify N4.md locally (1 of 2 files = 50% > 20% threshold).
    await browser.execute(async () => {
      const app = (window as any).app;
      const file = app.vault.getAbstractFileByPath("N4.md");
      if (file) {
        await app.vault.modify(file, "# Modified N4 for auto-sync abort\n");
      }
      for (const el of Array.from(document.querySelectorAll(".notice"))) {
        el.remove();
      }
    });

    const autoDiag = await browser.execute(async () => {
      const captured: string[] = [];
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of Array.from(m.addedNodes)) {
            if (node instanceof HTMLElement) {
              if (node.classList.contains("notice")) {
                const txt = node.textContent?.trim();
                if (txt) captured.push(txt);
              }
              for (const child of Array.from(
                node.querySelectorAll<HTMLElement>(".notice")
              )) {
                const txt = child.textContent?.trim();
                if (txt && !captured.includes(txt)) captured.push(txt);
              }
            }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const plugin = (window as any).app?.plugins?.plugins?.["myna-sync"];
      const app = (window as any).app;
      const filesBefore =
        app?.vault?.getFiles?.().map((f: any) => f.path) ?? [];
      const wasSyncing = plugin?.isSyncing;
      const pct = plugin?.settings?.protectModifyPercentage;
      const origErr = console.error;
      const consoleErrors: string[] = [];
      console.error = (...args: unknown[]) => {
        consoleErrors.push(args.map(String).join(" "));
        origErr.apply(console, args);
      };
      const consoleDebugs: string[] = [];
      const origDebug = console.debug;
      console.debug = (...args: unknown[]) => {
        const s = args.map(String).join(" ");
        if (
          s.includes("allFilesCount") ||
          s.includes("realModifyDeleteCount") ||
          s.includes("protectModifyPercentage")
        ) {
          consoleDebugs.push(s);
        }
        origDebug.apply(console, args);
      };
      try {
        await plugin.syncRun("auto");
      } finally {
        console.debug = origDebug;
        console.error = origErr;
        observer.disconnect();
      }
      const filesAfter = app?.vault?.getFiles?.().map((f: any) => f.path) ?? [];
      for (const el of Array.from(document.querySelectorAll(".notice"))) {
        const txt = el.textContent?.trim();
        if (txt && !captured.includes(txt)) {
          captured.push(txt);
        }
      }
      return {
        captured,
        wasSyncing,
        pct,
        consoleErrors,
        filesBefore,
        filesAfter,
        consoleDebugs,
      };
    });

    const modalCountAfterAuto: number = await browser.execute(
      () => document.querySelectorAll(".modal-container").length
    );
    expect(modalCountAfterAuto).toBe(0);

    const remoteAfterAuto = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(
      `${autoDiag.captured.join(" | ")} [diag: wasSyncing=${autoDiag.wasSyncing}, pct=${autoDiag.pct}, filesBefore=${autoDiag.filesBefore.join(",")}, filesAfter=${autoDiag.filesAfter.join(",")}, remoteAfter=${remoteAfterAuto.map((o) => o.key).join(",")}, dbg=${autoDiag.consoleDebugs.join("; ")}, errs=${autoDiag.consoleErrors.join("; ")}]`
    ).toContain("20%");
    const remainingNoteKeys = (
      await listRemoteObjects(endpointUrl, token, vaultId)
    )
      .filter((o) => !isRemoteMetadataFile(o.key))
      .map((o) => o.key)
      .sort();
    expect(remainingNoteKeys).toEqual(["N4.md", "N5.md"]);
  });
});
