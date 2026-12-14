import { strict as assert } from "node:assert";
import Module from "node:module";

const notices: string[] = [];

const obsidianStub = {
  Plugin: class {
    app: unknown;
    registerInterval(id: number): number {
      return id;
    }
  },
  PluginSettingTab: class {},
  Modal: class {},
  SecretComponent: class {},
  Setting: class {},
  Notice: class {
    constructor(msg: string) {
      notices.push(msg);
    }
  },
  Events: class {},
  FileSystemAdapter: class {},
  TFolder: class {},
  TFile: class {},
  Platform: {
    isAndroidApp: false,
    isIosApp: false,
    isMobile: false,
    isDesktop: true,
    isDesktopApp: true,
  },
  requireApiVersion: () => true,
  requestUrl: async () => ({
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    text: "",
    json: {},
  }),
  addIcon: () => {},
  setIcon: () => {},
  moment: {
    locale: () => "en",
  },
};

describe("Sync on Edit (#22)", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let origWindow: unknown;
  let MynaSyncPlugin: typeof import("../src/main").MynaSyncPlugin;
  let DEFAULT_SETTINGS: typeof import("../src/main").DEFAULT_SETTINGS;

  before(() => {
    origWindow = (globalThis as Record<string, unknown>).window;
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    origLoad = mod._load;
    mod._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "obsidian") {
        return obsidianStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    ({ MynaSyncPlugin, DEFAULT_SETTINGS } = require("../src/main"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  function installTimerSpy() {
    let nextId = 500;
    const activeTimers = new Map<number, { fn: () => void; ms: number }>();
    const clearCalls: number[] = [];

    (globalThis as Record<string, unknown>).window = {
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        activeTimers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id: number) => {
        clearCalls.push(id);
        activeTimers.delete(id);
      },
      setInterval: () => 1,
      clearInterval: () => {},
    };

    return { activeTimers, clearCalls };
  }

  function createTestPlugin() {
    const plugin = new MynaSyncPlugin(
      {} as never,
      { id: "myna-sync", name: "Myna Sync", version: "0.1.0" } as never
    );
    plugin.app = {
      vault: {
        configDir: ".obsidian",
      },
    } as never;
    plugin.settings = structuredClone(DEFAULT_SETTINGS);
    plugin.isSyncing = false;
    plugin.saveSettings = async () => {};
    return plugin;
  }

  it("defaults syncOnEditEnabled to false and syncOnEditDelayMs to 15000", () => {
    assert.equal(DEFAULT_SETTINGS.syncOnEditEnabled, false);
    assert.equal(DEFAULT_SETTINGS.syncOnEditDelayMs, 15000);
  });

  it("toggleSyncOnEdit preserves syncOnEditDelayMs, syncPaused, and cancels pending timer when turned off", async () => {
    const { activeTimers } = installTimerSpy();
    notices.length = 0;

    const plugin = createTestPlugin();
    plugin.settings.syncOnEditEnabled = true;
    plugin.settings.syncOnEditDelayMs = 5000;
    plugin.settings.syncPaused = false;
    plugin.settings.autoRunEveryMilliseconds = 60000;

    plugin.handleVaultEditEvent("notes/a.md");
    assert.equal(activeTimers.size, 1);
    assert.equal(plugin.hasPendingEditSync, true);

    await plugin.toggleSyncOnEdit();
    assert.equal(plugin.settings.syncOnEditEnabled, false);
    assert.equal(plugin.settings.syncOnEditDelayMs, 5000);
    assert.equal(plugin.settings.syncPaused, false);
    assert.equal(plugin.settings.autoRunEveryMilliseconds, 60000);
    assert.equal(activeTimers.size, 0);
    assert.equal(plugin.hasPendingEditSync, false);

    await plugin.toggleSyncOnEdit();
    assert.equal(plugin.settings.syncOnEditEnabled, true);
    assert.equal(plugin.settings.syncOnEditDelayMs, 5000);
  });

  it("coalesces rapid edits, skips ignored paths, and suppresses events during sync", async () => {
    const { activeTimers } = installTimerSpy();
    const plugin = createTestPlugin();
    plugin.settings.syncOnEditEnabled = true;
    plugin.settings.syncOnEditDelayMs = 5000;
    plugin.settings.ignorePaths = ["drafts/**"];

    const syncCalls: string[] = [];
    plugin.syncRun = async (source) => {
      syncCalls.push(source ?? "manual");
    };

    // Ignored path does not schedule sync
    plugin.handleVaultEditEvent("drafts/secret.md");
    plugin.handleVaultEditEvent(".obsidian/workspace.json");
    assert.equal(activeTimers.size, 0);

    // Self-trigger guard during isSyncing
    plugin.isSyncing = true;
    plugin.handleVaultEditEvent("notes/from-pull.md");
    assert.equal(activeTimers.size, 0);
    plugin.isSyncing = false;

    // Rapid edits coalesce into 1 timer
    plugin.handleVaultEditEvent("notes/one.md");
    plugin.handleVaultEditEvent("notes/two.md");
    plugin.handleVaultEditEvent("notes/one.md");
    assert.equal(activeTimers.size, 1);

    const timer = Array.from(activeTimers.values())[0];
    assert.equal(timer.ms, 5000);
    timer.fn();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(syncCalls, ["auto"]);
  });

  it("flushPendingEditSync runs only when enabled, unpaused, and dirty", async () => {
    installTimerSpy();
    const plugin = createTestPlugin();
    const syncCalls: string[] = [];
    plugin.syncRun = async (source) => {
      syncCalls.push(source ?? "manual");
    };

    // Disabled -> no flush
    plugin.hasLocalDirtyEventsSinceLastSync = true;
    await plugin.flushPendingEditSync();
    assert.deepEqual(syncCalls, []);

    // Enabled + paused -> no flush
    plugin.settings.syncOnEditEnabled = true;
    plugin.settings.syncPaused = true;
    await plugin.flushPendingEditSync();
    assert.deepEqual(syncCalls, []);

    // Enabled + unpaused + clean -> no flush
    plugin.settings.syncPaused = false;
    plugin.hasLocalDirtyEventsSinceLastSync = false;
    plugin.hasPendingEditSync = false;
    await plugin.flushPendingEditSync();
    assert.deepEqual(syncCalls, []);

    // Enabled + unpaused + dirty -> flushes immediately
    plugin.handleVaultEditEvent("notes/flush.md");
    await plugin.flushPendingEditSync();
    assert.deepEqual(syncCalls, ["auto"]);
    assert.equal(plugin.hasPendingEditSync, false);
  });
});
