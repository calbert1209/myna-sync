import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getLimitedToken,
  getServerEnv,
  listRemoteObjects,
  openMynaSyncSettingsTab,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueVaultId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

function writeBinaryFile(
  vaultDir: string,
  relPath: string,
  sizeBytes: number
): void {
  const fullPath = path.join(vaultDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, Buffer.alloc(sizeBytes, 0x61));
}

async function clickCheckConnectivityInSettings(): Promise<void> {
  const clicked = await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const checkItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("connectivity")
    );
    const btn = checkItem?.querySelector<HTMLButtonElement>(
      ".setting-item-control button"
    );
    if (!btn) {
      return false;
    }
    btn.click();
    return true;
  });

  if (!clicked) {
    throw new Error("Check Connectivity button not found in settings");
  }
}

async function expandAdvancedSettingsSection(): Promise<void> {
  const expanded = await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const summaries = Array.from(
      root.querySelectorAll<HTMLElement>(".myna-sync-collapsible-summary")
    );
    const advSummary = summaries.find((el) =>
      (el.textContent ?? "").toLowerCase().includes("advanced")
    );
    if (!advSummary) {
      return false;
    }
    const details = advSummary.closest("details");
    if (details && !details.open) {
      details.open = true;
    }
    return true;
  });

  if (!expanded) {
    throw new Error("Advanced Settings collapsible section not found");
  }
}

async function readSkipLargeFilesState(): Promise<{
  value: string;
  desc: string;
}> {
  return await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const skipItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("skip large files")
    );
    if (!skipItem) {
      throw new Error("Skip Large Files setting item not found");
    }
    const select = skipItem.querySelector<HTMLSelectElement>(
      ".setting-item-control select"
    );
    const desc =
      skipItem.querySelector<HTMLElement>(".setting-item-description")
        ?.textContent ?? "";
    return {
      value: select?.value ?? "",
      desc,
    };
  });
}

async function setSkipLargeFilesValue(value: string): Promise<void> {
  const updated = await browser.execute((targetValue: string) => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const skipItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("skip large files")
    );
    const select = skipItem?.querySelector<HTMLSelectElement>(
      ".setting-item-control select"
    );
    if (!select) {
      return false;
    }
    select.value = targetValue;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }, value);

  if (!updated) {
    throw new Error("Skip Large Files dropdown not found");
  }
}

describe("Issue #29: Align Client Large-File Skip Limit with Server maxFileMB", () => {
  const tempVaults: string[] = [];

  afterEach(() => {
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1: annotates active server limit and warns when threshold exceeds server maxFileMB", async () => {
    const { endpointUrl } = getServerEnv();
    const limitedToken = getLimitedToken();
    const vaultId = uniqueVaultId("maxfile-case1");
    await ensureRemoteVault(endpointUrl, limitedToken, vaultId);

    const vault = createTempVault("maxfile-c1");
    tempVaults.push(vault);

    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token: limitedToken,
      vaultId,
    });

    await openMynaSyncSettingsTab();
    await expandAdvancedSettingsSection();
    await clickCheckConnectivityInSettings();

    await browser.waitUntil(
      async () => {
        const state = await readSkipLargeFilesState();
        return state.desc.includes("Server limit: 5 MB.");
      },
      {
        timeout: 15_000,
        timeoutMsg:
          "Skip Large Files description did not annotate Server limit: 5 MB.",
      }
    );

    const initial = await readSkipLargeFilesState();
    expect(initial.value).toBe("-1");
    expect(initial.desc).toContain("Server limit: 5 MB.");
    expect(initial.desc).not.toContain("Warning:");

    await setSkipLargeFilesValue("10000000");
    await browser.waitUntil(
      async () => {
        const state = await readSkipLargeFilesState();
        return state.desc.includes("Warning:");
      },
      {
        timeout: 5_000,
        timeoutMsg: "Mismatch warning did not appear for 10 MB threshold",
      }
    );
    const highState = await readSkipLargeFilesState();
    expect(highState.desc).toContain("exceeds the server's 5 MB limit");

    await setSkipLargeFilesValue("1000000");
    await browser.waitUntil(
      async () => {
        const state = await readSkipLargeFilesState();
        return !state.desc.includes("Warning:");
      },
      {
        timeout: 5_000,
        timeoutMsg: "Mismatch warning did not clear for 1 MB threshold",
      }
    );
    const lowState = await readSkipLargeFilesState();
    expect(lowState.desc).toContain("Server limit: 5 MB.");

    await setSkipLargeFilesValue("-1");
    await closeSettingsModal();
  });

  it("Case 2: gracefully skips oversized unencrypted file pre-upload with Notice", async () => {
    const { endpointUrl } = getServerEnv();
    const limitedToken = getLimitedToken();
    const vaultId = uniqueVaultId("maxfile-case2");
    await ensureRemoteVault(endpointUrl, limitedToken, vaultId);

    const vault = createTempVault("maxfile-c2");
    tempVaults.push(vault);

    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token: limitedToken,
      vaultId,
    });

    await writeVaultFile(vault, "small.md", "# Small Note\nFits under 5 MB.\n");
    writeBinaryFile(vault, "oversized.bin", 8 * 1024 * 1024);

    const syncResult = await triggerSyncAndWait();
    expect(syncResult.lastSuccessTs).not.toBeNull();
    expect(
      syncResult.notices.some(
        (n) => n.includes("oversized.bin") && n.includes("5 MB")
      )
    ).toBe(true);

    const remoteObjects = await listRemoteObjects(
      endpointUrl,
      limitedToken,
      vaultId
    );
    const remoteKeys = remoteObjects.map((o) => o.key);
    expect(remoteKeys).toContain("small.md");
    expect(remoteKeys).not.toContain("oversized.bin");
  });

  it("Case 3: catches E2EE encryption size overhead pre-upload for ~4.9 MB boundary file", async () => {
    const { endpointUrl } = getServerEnv();
    const limitedToken = getLimitedToken();
    const vaultId = uniqueVaultId("maxfile-case3");
    await ensureRemoteVault(endpointUrl, limitedToken, vaultId);

    const vault = createTempVault("maxfile-c3");
    tempVaults.push(vault);

    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token: limitedToken,
      vaultId,
      password: "e2e-boundary-passphrase",
    });

    await writeVaultFile(vault, "small.md", "# Encrypted Small Note\n");
    // 16 bytes under 5 MiB plaintext; OpenSSL header + PKCS7 padding pushes sizeEnc > 5 MiB.
    writeBinaryFile(vault, "boundary.bin", 5 * 1024 * 1024 - 16);

    const syncResult = await triggerSyncAndWait();
    expect(syncResult.lastSuccessTs).not.toBeNull();
    const boundaryNotice = syncResult.notices.find(
      (n) => n.includes("boundary.bin") && n.includes("5 MB")
    );
    expect(
      boundaryNotice ?? `notices=${JSON.stringify(syncResult.notices)}`
    ).toContain("boundary.bin");

    const remoteObjects = await listRemoteObjects(
      endpointUrl,
      limitedToken,
      vaultId
    );
    expect(remoteObjects).toHaveLength(1);
  });

  it("Case 4: treats maxFileMB: 0 as unlimited without warnings or skips", async () => {
    const { endpointUrl, token: unlimitedToken } = getServerEnv();
    const vaultId = uniqueVaultId("maxfile-case4");
    await ensureRemoteVault(endpointUrl, unlimitedToken, vaultId);

    const vault = createTempVault("maxfile-c4");
    tempVaults.push(vault);

    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token: unlimitedToken,
      vaultId,
    });

    await openMynaSyncSettingsTab();
    await expandAdvancedSettingsSection();
    await clickCheckConnectivityInSettings();

    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const plugin = app?.plugins?.plugins?.["myna-sync"];
          return plugin?.serverMaxFileMB === 0;
        }),
      {
        timeout: 15_000,
        timeoutMsg:
          "serverMaxFileMB did not update to 0 after connectivity check",
      }
    );

    const settingsState = await readSkipLargeFilesState();
    expect(settingsState.desc).not.toContain("Server limit:");
    expect(settingsState.desc).not.toContain("0 MB");
    expect(settingsState.desc).not.toContain("Warning:");
    await closeSettingsModal();

    await writeVaultFile(vault, "small.md", "# Unlimited Small Note\n");
    writeBinaryFile(vault, "oversized.bin", 8 * 1024 * 1024);

    const syncResult = await triggerSyncAndWait();
    expect(syncResult.lastSuccessTs).not.toBeNull();
    expect(syncResult.notices.some((n) => n.includes("oversized.bin"))).toBe(
      false
    );

    const remoteObjects = await listRemoteObjects(
      endpointUrl,
      unlimitedToken,
      vaultId
    );
    const remoteKeys = remoteObjects.map((o) => o.key);
    expect(remoteKeys).toContain("small.md");
    expect(remoteKeys).toContain("oversized.bin");
  });
});
