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
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function toggleStatusBarInSettings(enabled: boolean): Promise<void> {
  await browser.execute((targetEnabled: boolean) => {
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
    const statusItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("show last successful sync in status bar")
    );
    const checkbox = statusItem?.querySelector<HTMLElement>(
      ".checkbox-container"
    );
    if (!checkbox) {
      throw new Error(
        "Show Last Successful Sync In Status Bar toggle not found"
      );
    }
    const isCurrentlyOn = checkbox.classList.contains("is-enabled");
    if (isCurrentlyOn !== targetEnabled) {
      checkbox.click();
    }
  }, enabled);
}

describe("Clickable, Live-Toggleable Status Bar & Remove Reset-Time Setting (#12 / #34)", () => {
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

  it("triggers manual sync on status bar click, toggles live without duplicates/reload, and removes reset-time setting", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueId("status-bar");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultDir = trackVault(createTempVault("status-bar-1"));
    await switchToVault(vaultDir);
    await configureVaultPlugin(vaultDir, {
      endpointUrl,
      token,
      vaultId,
    });

    await writeVaultFile(vaultDir, "StatusTest.md", "# Status Bar Test\n");

    // Case 1: Clickable status bar triggers manual sync.
    const statusBarSelector = ".status-bar .myna-sync-status-bar-item";
    const statusBarEl = await $(statusBarSelector);
    await statusBarEl.waitForExist({ timeout: 10000 });

    const classes = await statusBarEl.getAttribute("class");
    expect(classes).toContain("mod-clickable");

    const initialText = await statusBarEl.getText();
    await statusBarEl.click();

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        return objs.some((o) => o.key === "StatusTest.md");
      },
      {
        timeout: 20000,
        interval: 300,
        timeoutMsg: "Expected clicking status bar to upload StatusTest.md",
      }
    );

    await browser.waitUntil(
      async () => {
        const text = await statusBarEl.getText();
        return text !== initialText && !text.toLowerCase().includes("syncing");
      },
      {
        timeout: 10000,
        interval: 250,
        timeoutMsg: "Expected status bar text to update after sync",
      }
    );

    // Case 2: Live visibility toggling without reload or duplicate elements.
    await browser.execute(() => {
      for (const el of Array.from(document.querySelectorAll(".notice"))) {
        el.remove();
      }
    });

    await openMynaSyncSettingsTab();

    // Case 3: Verify Reset Last Successful Sync Time is removed.
    const settingNames: string[] = await browser.execute(() => {
      const app = (window as any).app;
      const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
      for (const details of Array.from(
        root.querySelectorAll<HTMLDetailsElement>("details")
      )) {
        details.open = true;
      }
      return Array.from(
        root.querySelectorAll<HTMLElement>(".setting-item-name")
      )
        .map((el) => el.textContent?.trim() ?? "")
        .filter(Boolean);
    });
    expect(settingNames).not.toContain("Reset Last Successful Sync Time");

    // Toggle off -> immediately hidden, no reload notice.
    await toggleStatusBarInSettings(false);
    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".status-bar .myna-sync-status-bar-item")
              .length === 0
        ),
      { timeout: 5000, timeoutMsg: "Expected status bar item to disappear" }
    );

    const noticesOnToggle: string[] = await browser.execute(() =>
      Array.from(document.querySelectorAll(".notice")).map((n) =>
        (n.textContent ?? "").trim()
      )
    );
    expect(
      noticesOnToggle.some((n) => n.toLowerCase().includes("reload"))
    ).toBe(false);

    // Toggle on -> off -> on again -> exactly 1 status bar item.
    await toggleStatusBarInSettings(true);
    await toggleStatusBarInSettings(false);
    await toggleStatusBarInSettings(true);
    await closeSettingsModal();

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelectorAll(".status-bar .myna-sync-status-bar-item")
              .length === 1
        ),
      {
        timeout: 5000,
        timeoutMsg: "Expected exactly 1 status bar item after repeated toggles",
      }
    );

    const count = await browser.execute(
      () =>
        document.querySelectorAll(".status-bar .myna-sync-status-bar-item")
          .length
    );
    expect(count).toBe(1);
  });
});
