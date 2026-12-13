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

async function openContextMenuForFile(relPath: string): Promise<string[]> {
  await browser.execute(async () => {
    const app = (window as any).app;
    const leaf = app?.workspace?.getLeavesOfType?.("file-explorer")?.[0];
    if (leaf) {
      await app.workspace.revealLeaf(leaf);
    }
  });

  const selector = `.nav-file-title[data-path="${relPath}"]`;
  const el = await $(selector);
  await el.waitForExist({ timeout: 10000 });

  const titles = await browser.execute((sel: string) => {
    const app = (window as any).app;
    const workspace = app?.workspace;
    const target = document.querySelector<HTMLElement>(sel);
    if (!target || !workspace) {
      throw new Error(`File explorer item or workspace not found: ${sel}`);
    }

    let capturedTitles: string[] | null = null;
    const origTrigger = workspace.trigger;
    workspace.trigger = function (name: string, ...args: any[]) {
      if (name === "file-menu" && args[0]) {
        const menu = args[0];
        const origShowMouse = menu.showAtMouseEvent;
        const origShowPos = menu.showAtPosition;
        menu.showAtMouseEvent = () => menu;
        menu.showAtPosition = () => menu;
        try {
          const res = origTrigger.call(this, name, ...args);
          const items: any[] = Array.isArray(menu.items) ? menu.items : [];
          capturedTitles = items
            .map((it) =>
              String(it?.title ?? it?.titleEl?.textContent ?? "").trim()
            )
            .filter(Boolean);
          return res;
        } finally {
          menu.showAtMouseEvent = origShowMouse;
          menu.showAtPosition = origShowPos;
        }
      }
      return origTrigger.call(this, name, ...args);
    };

    try {
      target.scrollIntoView({ block: "center" });
      const rect = target.getBoundingClientRect();
      target.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: rect.left + Math.max(4, rect.width / 2),
          clientY: rect.top + Math.max(4, rect.height / 2),
        })
      );
    } finally {
      workspace.trigger = origTrigger;
    }

    if (!capturedTitles) {
      throw new Error("file-menu event was not triggered on right-click");
    }
    return capturedTitles;
  }, selector);

  return titles;
}

async function setNoticeLevelInSettings(
  level: "info" | "debug"
): Promise<void> {
  await openMynaSyncSettingsTab();
  await browser.execute((targetLevel: string) => {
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
    const levelItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("alter notice level")
    );
    const select = levelItem?.querySelector<HTMLSelectElement>("select");
    if (!select) {
      throw new Error("Alter Notice Level dropdown not found");
    }
    select.value = targetLevel;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, level);
  await closeSettingsModal();
  await browser
    .waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelectorAll(".modal-container").length === 0
        ),
      { timeout: 5000 }
    )
    .catch(() => {});
  await browser.pause(150);
}

describe("Remove Debug Context Menu Pollution & Internal Toast Leaks (#11 / #33)", () => {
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

  it("hides Check file stats at info level, toggles dynamically with debug level, and emits clean info toasts", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("ui-polish");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("ui-polish-1"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultDir, "Sample.md", "# Sample note\n");

    // Case 1: Context menu clean at default info log level.
    const infoTitles = await openContextMenuForFile("Sample.md");
    expect(infoTitles).not.toContain("Check file stats");

    // Case 2: Dynamic toggle to debug without reload exposes Check file stats.
    await setNoticeLevelInSettings("debug");
    const debugTitles = await openContextMenuForFile("Sample.md");
    expect(debugTitles).toContain("Check file stats");

    // Switching back to info immediately hides it again.
    await setNoticeLevelInSettings("info");
    const restoredTitles = await openContextMenuForFile("Sample.md");
    expect(restoredTitles).not.toContain("Check file stats");

    // Case 3: Clean info-level sync toasts without (myna) or 1/2 / 2/2 prefixes.
    const syncRes = await triggerSyncAndWait();
    expect(syncRes.lastSuccessTs).not.toBeNull();
    expect(syncRes.notices.length).toBeGreaterThan(0);
    for (const notice of syncRes.notices) {
      expect(notice).not.toContain("(myna)");
      expect(notice).not.toContain("1/2");
      expect(notice).not.toContain("2/2");
    }
    expect(syncRes.notices.some((n) => n.includes("Myna Sync: syncing"))).toBe(
      true
    );
    expect(
      syncRes.notices.some((n) => n.includes("Myna Sync: up to date"))
    ).toBe(true);
  });
});
