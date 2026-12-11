import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { browser } from "@wdio/globals";
import type {
  ConflictActionType,
  MynaSyncPluginSettings,
} from "../../src/baseTypes";

const PLUGIN_ID = "myna-sync";
const DB_NAME = "myna-sync-db";
const AUTH_TOKEN_SECRET_ID = "e2e-auth-token";
const ENCRYPTION_PASSWORD_SECRET_ID = "e2e-encryption-password";

type IndexedDbSnapshot = Record<
  string,
  Array<{ key: IDBValidKey; value: unknown }>
>;

interface VaultSessionState {
  secrets: Record<string, string>;
  indexedDb?: IndexedDbSnapshot;
}

export interface VaultPluginConfig {
  endpointUrl: string;
  token: string;
  vaultId: string;
  password?: string;
  conflictAction?: ConflictActionType;
}

export interface SyncRunResult {
  notices: string[];
  lastSuccessTs: number | null;
  lastFailedTs: number | null;
}

export interface ConflictDropdownState {
  value: string;
  options: Array<{ value: string; label: string }>;
}

interface E2EWindow extends Window {
  __mynaE2ENotices?: string[];
  __mynaE2ENoticeObserver?: MutationObserver;
}

const vaultStates = new Map<string, VaultSessionState>();
let activeVaultPath: string | undefined;

export function getServerEnv(): { endpointUrl: string; token: string } {
  const endpointUrl = (process.env.MYNA_ENDPOINT ?? "")
    .trim()
    .replace(/\/+$/, "");
  const token = (process.env.MYNA_TOKEN ?? "").trim();
  if (!endpointUrl || !token) {
    throw new Error(
      "MYNA_ENDPOINT and MYNA_TOKEN must be set (normally populated by wdio.conf.mts onPrepare)"
    );
  }
  return { endpointUrl, token };
}

export function getLimitedToken(): string {
  const token = (process.env.MYNA_LIMITED_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "MYNA_LIMITED_TOKEN must be set (normally populated by wdio.conf.mts onPrepare)"
    );
  }
  return token;
}

export async function ensureRemoteVault(
  endpointUrl: string,
  token: string,
  vaultId: string
): Promise<void> {
  const res = await fetch(`${endpointUrl}/v1/vaults`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: vaultId }),
  });
  if (!res.ok && res.status !== 409) {
    const body = await res.text();
    throw new Error(
      `Failed to ensure remote vault "${vaultId}": ${res.status} ${body}`
    );
  }
}

export function createTempVault(
  label: string,
  initialDataJson?: Partial<MynaSyncPluginSettings> & Record<string, unknown>
): string {
  const vaultDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `myna-e2e-vault-${label}-`)
  );
  fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, ".obsidian", "app.json"),
    "{}\n",
    "utf-8"
  );

  if (initialDataJson !== undefined) {
    const pluginDir = path.join(vaultDir, ".obsidian", "plugins", PLUGIN_ID);
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "data.json"),
      JSON.stringify(initialDataJson, null, 2),
      "utf-8"
    );
  }

  vaultStates.set(vaultDir, { secrets: {} });
  return vaultDir;
}

export function removeTempVault(vaultDir: string): void {
  vaultStates.delete(vaultDir);
  if (activeVaultPath === vaultDir) {
    activeVaultPath = undefined;
  }
  fs.rmSync(vaultDir, { recursive: true, force: true });
}

async function snapshotIndexedDb(): Promise<IndexedDbSnapshot> {
  return await browser.execute(async (dbName: string) => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === dbName)) {
      return {};
    }

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    try {
      const storeNames = Array.from(db.objectStoreNames);
      if (storeNames.length === 0) {
        return {};
      }
      const snapshot: Record<
        string,
        Array<{ key: IDBValidKey; value: unknown }>
      > = {};
      const tx = db.transaction(storeNames, "readonly");
      await Promise.all(
        storeNames.map(
          (storeName) =>
            new Promise<void>((resolve, reject) => {
              const store = tx.objectStore(storeName);
              const entries: Array<{ key: IDBValidKey; value: unknown }> = [];
              const cursorReq = store.openCursor();
              cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (cursor) {
                  entries.push({ key: cursor.key, value: cursor.value });
                  cursor.continue();
                } else {
                  snapshot[storeName] = entries;
                  resolve();
                }
              };
              cursorReq.onerror = () => reject(cursorReq.error);
            })
        )
      );
      return snapshot;
    } finally {
      db.close();
    }
  }, DB_NAME);
}

async function restoreIndexedDb(snapshot: IndexedDbSnapshot): Promise<void> {
  const storeNames = Object.keys(snapshot);
  if (storeNames.length === 0) {
    return;
  }

  await browser.execute(
    async (dbName: string, data: IndexedDbSnapshot) => {
      const openDbWithStores = (
        storesToCreate: string[],
        version?: number
      ): Promise<IDBDatabase> =>
        new Promise<IDBDatabase>((resolve, reject) => {
          const req =
            version === undefined
              ? indexedDB.open(dbName)
              : indexedDB.open(dbName, version);
          req.onupgradeneeded = () => {
            const upgradeDb = req.result;
            for (const name of storesToCreate) {
              if (!upgradeDb.objectStoreNames.contains(name)) {
                upgradeDb.createObjectStore(name);
              }
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });

      const names = Object.keys(data);
      let db = await openDbWithStores(names);

      const missingStores = names.filter(
        (n) => !db.objectStoreNames.contains(n)
      );
      if (missingStores.length > 0) {
        const nextVersion = db.version + 1;
        db.close();
        db = await openDbWithStores(missingStores, nextVersion);
      }

      try {
        const existingStores = names.filter((n) =>
          db.objectStoreNames.contains(n)
        );
        if (existingStores.length === 0) {
          return;
        }
        const tx = db.transaction(existingStores, "readwrite");
        for (const storeName of existingStores) {
          const store = tx.objectStore(storeName);
          store.clear();
          for (const entry of data[storeName]) {
            store.put(entry.value, entry.key);
          }
        }
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
    DB_NAME,
    snapshot
  );
}

async function waitForPluginReady(): Promise<void> {
  await browser.waitUntil(
    async () => {
      return await browser.execute((pluginId: string) => {
        const app = (window as any).app;
        const plugin = app?.plugins?.plugins?.[pluginId];
        return Boolean(plugin?.db && plugin.vaultRandomID);
      }, PLUGIN_ID);
    },
    {
      timeout: 20_000,
      timeoutMsg: "Timed out waiting for Myna Sync plugin to initialize",
    }
  );
}

async function seedSecretsInApp(
  secrets: Record<string, string>
): Promise<void> {
  const entries = Object.entries(secrets).map(([id, value]) => ({ id, value }));
  if (entries.length === 0) {
    return;
  }
  await browser.execute(
    (secretEntries: Array<{ id: string; value: string }>) => {
      const app = (window as any).app;
      if (!app?.secretStorage?.setSecret) {
        throw new Error(
          "Obsidian app.secretStorage.setSecret is unavailable (requires Obsidian >= 1.11.4)"
        );
      }
      for (const { id, value } of secretEntries) {
        app.secretStorage.setSecret(id, value);
      }
    },
    entries
  );
}

/**
 * Switches Obsidian to the target vault directory in-place (`copy: false`),
 * preserving both on-disk files and the vault's IndexedDB (`localforage`) +
 * `SecretStorage` state across vault switches.
 */
export async function switchToVault(vaultDir: string): Promise<void> {
  if (activeVaultPath && activeVaultPath !== vaultDir) {
    const prevState = vaultStates.get(activeVaultPath) ?? { secrets: {} };
    prevState.indexedDb = await snapshotIndexedDb();
    vaultStates.set(activeVaultPath, prevState);
  }

  await browser.reloadObsidian({ vault: vaultDir, copy: false });
  activeVaultPath = vaultDir;
  await waitForPluginReady();

  const state = vaultStates.get(vaultDir);
  if (state) {
    await seedSecretsInApp(state.secrets);
    if (state.indexedDb && Object.keys(state.indexedDb).length > 0) {
      await restoreIndexedDb(state.indexedDb);
      await browser.execute(async (pluginId: string) => {
        const app = (window as any).app;
        await app.plugins.disablePlugin(pluginId);
        await app.plugins.enablePlugin(pluginId);
      }, PLUGIN_ID);
      await waitForPluginReady();
    }
  }
}

export async function configureVaultPlugin(
  vaultDir: string,
  config: VaultPluginConfig
): Promise<void> {
  const secrets: Record<string, string> = {
    [AUTH_TOKEN_SECRET_ID]: config.token,
  };
  if (config.password) {
    secrets[ENCRYPTION_PASSWORD_SECRET_ID] = config.password;
  }

  const state = vaultStates.get(vaultDir) ?? { secrets: {} };
  state.secrets = { ...state.secrets, ...secrets };
  vaultStates.set(vaultDir, state);

  await seedSecretsInApp(state.secrets);

  await browser.execute(
    async (
      pluginId: string,
      cfg: {
        endpointUrl: string;
        authTokenSecretId: string;
        vaultId: string;
        passwordSecretId: string;
        encryptionMethod: string;
        conflictAction?: ConflictActionType;
      }
    ) => {
      const app = (window as any).app;
      const plugin = app.plugins.plugins[pluginId];
      if (!plugin) {
        throw new Error(`Plugin ${pluginId} is not loaded`);
      }
      plugin.settings.remote = {
        ...plugin.settings.remote,
        endpointUrl: cfg.endpointUrl,
        authTokenSecretId: cfg.authTokenSecretId,
        vaultId: cfg.vaultId,
      };
      plugin.settings.autoRunEveryMilliseconds = -1;
      plugin.settings.initRunAfterMilliseconds = -1;
      plugin.settings.syncOnLoad = false;
      plugin.settings.protectModifyPercentage = 100;
      plugin.settings.passwordSecretId = cfg.passwordSecretId;
      plugin.settings.encryptionMethod = cfg.encryptionMethod;
      if (cfg.conflictAction !== undefined) {
        plugin.settings.conflictAction = cfg.conflictAction;
      }
      await plugin.saveSettings();
    },
    PLUGIN_ID,
    {
      endpointUrl: config.endpointUrl,
      authTokenSecretId: AUTH_TOKEN_SECRET_ID,
      vaultId: config.vaultId,
      passwordSecretId: config.password ? ENCRYPTION_PASSWORD_SECRET_ID : "",
      encryptionMethod: config.password ? "openssl-base64" : "unknown",
      conflictAction: config.conflictAction,
    }
  );
}

export async function openConflictActionDropdownInSettings(): Promise<ConflictDropdownState> {
  await browser.execute(async (pluginId: string) => {
    const app = (window as any).app;
    await app.setting.open();
    const tab = app.setting.pluginTabs?.find(
      (t: any) => t.id === pluginId || t.plugin?.manifest?.id === pluginId
    );
    if (tab) {
      app.setting.openTab(tab);
      if (
        tab.containerEl &&
        tab.containerEl.querySelectorAll(".myna-sync-collapsible-summary")
          .length === 0
      ) {
        tab.display();
      }
    } else if (typeof app.setting.openTabById === "function") {
      app.setting.openTabById(pluginId);
    }
  }, PLUGIN_ID);

  try {
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const root: ParentNode =
            app?.setting?.activeTab?.containerEl ?? document;
          return (
            root.querySelectorAll(".myna-sync-collapsible-summary").length > 0
          );
        }),
      {
        timeout: 10_000,
        timeoutMsg: "Myna Sync settings tab did not render",
      }
    );
  } catch (err) {
    const diag = await browser.execute(() => {
      const app = (window as any).app;
      let displayErr: string | null = null;
      try {
        app?.setting?.activeTab?.display?.();
      } catch (e: unknown) {
        displayErr = e instanceof Error ? e.stack ?? e.message : String(e);
      }
      return {
        hasSetting: Boolean(app?.setting),
        activeTabId: app?.setting?.activeTab?.id ?? null,
        displayErr,
        activeTabText: (
          app?.setting?.activeTab?.containerEl?.textContent ?? ""
        ).slice(0, 200),
      };
    });
    throw new Error(`${(err as Error).message} | diag=${JSON.stringify(diag)}`);
  }

  const result = await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const summaries = Array.from(
      root.querySelectorAll<HTMLElement>(".myna-sync-collapsible-summary")
    );
    const advSummary = summaries.find((el) =>
      (el.textContent ?? "").toLowerCase().includes("advanced")
    );
    if (!advSummary) {
      throw new Error("Could not find Advanced Settings collapsible section");
    }
    const details = advSummary.closest("details");
    if (details && !details.open) {
      advSummary.click();
    }

    const settingItems = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const conflictItem = settingItems.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("action for conflict")
    );
    if (!conflictItem) {
      throw new Error("Could not find Action For Conflict setting");
    }

    const select = conflictItem.querySelector<HTMLSelectElement>("select");
    if (!select) {
      throw new Error("Could not find dropdown select for Action For Conflict");
    }

    return {
      value: select.value,
      options: Array.from(select.options).map((opt) => ({
        value: opt.value,
        label: (opt.textContent ?? "").trim(),
      })),
    };
  });

  await browser.execute(() => {
    const app = (window as any).app;
    app.setting.close();
  });

  return result;
}

export async function triggerSyncAndWait(options?: {
  allowFailure?: boolean;
}): Promise<SyncRunResult> {
  const before = await browser.execute(async (pluginId: string) => {
    const app = (window as any).app;
    const plugin = app.plugins.plugins[pluginId];
    const w = window as unknown as E2EWindow;

    // Install a DOM observer to capture only Notice toasts added during this sync
    const notices: string[] = [];
    w.__mynaE2ENotices = notices;
    const recordNotice = (node: Node) => {
      if (node instanceof HTMLElement && node.classList.contains("notice")) {
        const text = (node.textContent ?? "").trim();
        if (text) {
          notices.push(text);
        }
      }
    };
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach(recordNotice);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    w.__mynaE2ENoticeObserver = observer;

    const getTs = async (
      tbl: { getItem?: (k: string) => Promise<unknown> } | undefined,
      key: string
    ): Promise<number | null> => {
      const val = await tbl?.getItem?.(key);
      return typeof val === "number" ? val : null;
    };
    const prevSuccess = await getTs(
      plugin.db?.simpleKVForMiscTbl,
      `${plugin.vaultRandomID}-lastSuccessSyncMillis`
    );
    const prevFailed = await getTs(
      plugin.db?.simpleKVForMiscTbl,
      `${plugin.vaultRandomID}-lastFailedSyncMillis`
    );

    app.commands.executeCommandById(`${pluginId}:start-sync`);
    return { prevSuccess, prevFailed };
  }, PLUGIN_ID);

  await browser.waitUntil(
    async () => {
      return await browser.execute(
        async (
          pluginId: string,
          prevSuccess: number | null,
          prevFailed: number | null
        ) => {
          const app = (window as any).app;
          const plugin = app.plugins.plugins[pluginId];
          if (plugin.isSyncing) {
            return false;
          }
          const rawSuccess = await plugin.db?.simpleKVForMiscTbl?.getItem?.(
            `${plugin.vaultRandomID}-lastSuccessSyncMillis`
          );
          const rawFailed = await plugin.db?.simpleKVForMiscTbl?.getItem?.(
            `${plugin.vaultRandomID}-lastFailedSyncMillis`
          );
          const curSuccess = typeof rawSuccess === "number" ? rawSuccess : null;
          const curFailed = typeof rawFailed === "number" ? rawFailed : null;
          return curSuccess !== prevSuccess || curFailed !== prevFailed;
        },
        PLUGIN_ID,
        before.prevSuccess,
        before.prevFailed
      );
    },
    {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: "Timed out waiting for Myna Sync run to complete",
    }
  );

  const after = await browser.execute(async (pluginId: string) => {
    const app = (window as any).app;
    const plugin = app.plugins.plugins[pluginId];
    const w = window as unknown as E2EWindow;
    if (w.__mynaE2ENoticeObserver) {
      const pending = w.__mynaE2ENoticeObserver.takeRecords();
      for (const m of pending) {
        m.addedNodes.forEach((node) => {
          if (
            node instanceof HTMLElement &&
            node.classList.contains("notice")
          ) {
            const text = (node.textContent ?? "").trim();
            if (text) {
              w.__mynaE2ENotices?.push(text);
            }
          }
        });
      }
      w.__mynaE2ENoticeObserver.disconnect();
    }
    delete w.__mynaE2ENoticeObserver;
    const notices: string[] = w.__mynaE2ENotices ?? [];
    delete w.__mynaE2ENotices;

    const rawSuccess = await plugin.db?.simpleKVForMiscTbl?.getItem?.(
      `${plugin.vaultRandomID}-lastSuccessSyncMillis`
    );
    const rawFailed = await plugin.db?.simpleKVForMiscTbl?.getItem?.(
      `${plugin.vaultRandomID}-lastFailedSyncMillis`
    );
    const lastSuccessTs = typeof rawSuccess === "number" ? rawSuccess : null;
    const lastFailedTs = typeof rawFailed === "number" ? rawFailed : null;

    return { notices, lastSuccessTs, lastFailedTs };
  }, PLUGIN_ID);

  if (!options?.allowFailure && after.lastFailedTs !== before.prevFailed) {
    throw new Error(
      `Sync failed (lastFailedTs=${after.lastFailedTs}). Notices: ${JSON.stringify(after.notices)}`
    );
  }

  return after;
}

export async function writeVaultFile(
  vaultDir: string,
  relPath: string,
  content: string,
  mtimeMs?: number
): Promise<void> {
  const fullPath = path.join(vaultDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(fullPath, sec, sec);
  }
  // Give Obsidian's file watcher a brief moment to index new/updated files
  await browser.pause(150);
}

export function readVaultFile(vaultDir: string, relPath: string): string {
  return fs.readFileSync(path.join(vaultDir, relPath), "utf-8");
}

export function listVaultMarkdownFilesOnDisk(vaultDir: string): string[] {
  return fs
    .readdirSync(vaultDir)
    .filter((name) => !name.startsWith(".") && name.endsWith(".md"))
    .sort();
}

export async function listFileExplorerPaths(): Promise<string[]> {
  await browser.waitUntil(
    async () =>
      await browser.execute(
        () => document.querySelectorAll(".nav-file-title[data-path]").length > 0
      ),
    {
      timeout: 10_000,
      timeoutMsg: "File Explorer did not render any file entries",
    }
  );
  return await browser.execute(() => {
    return Array.from(
      document.querySelectorAll<HTMLElement>(".nav-file-title[data-path]")
    )
      .map((el) => el.getAttribute("data-path") ?? "")
      .filter((p) => p !== "")
      .sort();
  });
}

export async function seedSecret(
  vaultDir: string,
  secretId: string,
  secretValue: string
): Promise<void> {
  const state = vaultStates.get(vaultDir) ?? { secrets: {} };
  state.secrets[secretId] = secretValue;
  vaultStates.set(vaultDir, state);
  await seedSecretsInApp({ [secretId]: secretValue });
}

export function readPluginDataJson(
  vaultDir: string
): Partial<MynaSyncPluginSettings> {
  const dataPath = path.join(
    vaultDir,
    ".obsidian",
    "plugins",
    PLUGIN_ID,
    "data.json"
  );
  if (!fs.existsSync(dataPath)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(dataPath, "utf-8"));
}

export async function listRemoteObjects(
  endpointUrl: string,
  token: string,
  vaultId: string
): Promise<Array<{ key: string; size: number }>> {
  const res = await fetch(
    `${endpointUrl}/v1/vaults/${encodeURIComponent(vaultId)}/objects`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );
  if (!res.ok) {
    throw new Error(`Failed to list remote objects: ${res.status}`);
  }
  const data = (await res.json()) as {
    objects?: Array<{ key: string; size: number }>;
  };
  return data.objects ?? [];
}

export async function openMynaSyncSettingsTab(): Promise<void> {
  await browser.execute((pluginId: string) => {
    const app = (window as any).app;
    app.setting.open();
    if (typeof app.setting.openTabById === "function") {
      app.setting.openTabById(pluginId);
    } else {
      const tab = app.setting.pluginTabs?.find(
        (t: any) => t.id === pluginId || t.plugin?.manifest?.id === pluginId
      );
      if (tab) {
        app.setting.openTab(tab);
      }
    }
  }, PLUGIN_ID);

  await browser.waitUntil(
    async () =>
      await browser.execute(() => {
        const app = (window as any).app;
        const root: ParentNode =
          app?.setting?.activeTab?.containerEl ?? document;
        return (
          root.querySelectorAll(".myna-sync-collapsible-summary").length > 0
        );
      }),
    {
      timeout: 10_000,
      timeoutMsg: "Myna Sync settings tab did not render",
    }
  );
}

export async function closeSettingsModal(): Promise<void> {
  await browser.execute(() => {
    const app = (window as any).app;
    app?.setting?.close?.();
  });
}
