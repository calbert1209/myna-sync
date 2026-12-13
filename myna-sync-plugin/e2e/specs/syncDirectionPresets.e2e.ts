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

describe("Simplify Sync Direction into Clear Human Presets (#15 / #36)", () => {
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

  it("renders human-friendly Sync Direction labels without (experimental) or <ol>, updates inline hint without collapsing <details>, and persists enum values", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("sync-dir");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("sync-dir-1"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    await openMynaSyncSettingsTab();

    // Expand Advanced Settings <details> and verify open=true.
    const initial = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;

      const advDetails = Array.from(
        root.querySelectorAll<HTMLDetailsElement>("details")
      ).find((d) =>
        (d.querySelector("summary")?.textContent ?? "")
          .toLowerCase()
          .includes("advanced")
      );
      if (!advDetails) {
        throw new Error("Advanced Settings <details> not found");
      }
      advDetails.open = true;

      const items = Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item")
      );
      const dirItem = items.find((item) =>
        (item.querySelector(".setting-item-name")?.textContent ?? "")
          .toLowerCase()
          .includes("sync direction")
      );
      if (!dirItem) {
        throw new Error("Sync Direction setting item not found");
      }

      const title =
        dirItem.querySelector(".setting-item-name")?.textContent?.trim() ?? "";
      const descEl = dirItem.querySelector(".setting-item-description");
      const hasOl = Boolean(descEl?.querySelector("ol"));
      const options = Array.from(
        dirItem.querySelectorAll<HTMLSelectElement>("select")[0]?.options ?? []
      ).map((o) => ({
        value: o.value,
        label: o.textContent?.trim() ?? "",
      }));

      return {
        advOpen: advDetails.open,
        title,
        hasOl,
        options,
      };
    });

    expect(initial.advOpen).toBe(true);
    expect(initial.title.toLowerCase()).not.toContain("experimental");
    expect(initial.hasOl).toBe(false);
    expect(initial.options).toEqual([
      { value: "bidirectional", label: "Two-way sync (default)" },
      {
        value: "incremental_push_only",
        label: "Upload only (backup, never delete remote)",
      },
      {
        value: "incremental_push_and_delete_only",
        label: "Mirror local → remote (upload & delete remote)",
      },
      {
        value: "incremental_pull_only",
        label: "Download only (never delete local)",
      },
      {
        value: "incremental_pull_and_delete_only",
        label: "Mirror remote → local (download & delete local)",
      },
    ]);

    const modes = [
      "bidirectional",
      "incremental_push_only",
      "incremental_push_and_delete_only",
      "incremental_pull_only",
      "incremental_pull_and_delete_only",
    ] as const;

    const seenHints: string[] = [];
    for (const mode of modes) {
      const stepState = await browser.execute((targetMode: string) => {
        const app = (window as any).app;
        const root: ParentNode =
          app?.setting?.activeTab?.containerEl ?? document;

        const advDetails = Array.from(
          root.querySelectorAll<HTMLDetailsElement>("details")
        ).find((d) =>
          (d.querySelector("summary")?.textContent ?? "")
            .toLowerCase()
            .includes("advanced")
        );
        const dirItem = Array.from(
          root.querySelectorAll<HTMLElement>(".setting-item")
        ).find((item) =>
          (item.querySelector(".setting-item-name")?.textContent ?? "")
            .toLowerCase()
            .includes("sync direction")
        );
        const select = dirItem?.querySelector<HTMLSelectElement>("select");
        if (!select) {
          throw new Error("Sync Direction select not found");
        }
        select.value = targetMode;
        select.dispatchEvent(new Event("change", { bubbles: true }));

        const hintEl = dirItem?.querySelector<HTMLElement>(
          ".myna-sync-direction-hint"
        );
        return {
          advOpen: advDetails?.open ?? false,
          hintText: hintEl?.textContent?.trim() ?? "",
          isDestructive: hintEl?.classList.contains("is-destructive") ?? false,
        };
      }, mode);

      expect(stepState.advOpen).toBe(true);
      expect(stepState.hintText.length).toBeGreaterThan(0);
      if (mode.includes("and_delete")) {
        expect(stepState.isDestructive).toBe(true);
        expect(stepState.hintText.toLowerCase()).toContain("destructive");
      } else {
        expect(stepState.isDestructive).toBe(false);
      }
      seenHints.push(stepState.hintText);
    }

    expect(new Set(seenHints).size).toBe(5);

    await closeSettingsModal();
    const dataJson = readPluginDataJson(vaultDir);
    expect(dataJson.syncDirection).toBe("incremental_pull_and_delete_only");
  });
});
