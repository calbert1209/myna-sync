import { strict as assert } from "assert";
import Module from "module";

const obsidianStub = {
  Plugin: class {
    app: unknown;
    registeredIntervals: number[] = [];
    registerInterval(id: number): number {
      this.registeredIntervals.push(id);
      return id;
    }
  },
  PluginSettingTab: class {},
  Modal: class {},
  SecretComponent: class {},
  Setting: class {},
  Notice: class {},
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
  requireApiVersion: (_version: string) => true,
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

describe("MynaSyncPlugin auto-sync scheduling", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let origWindow: unknown;
  let MynaSyncPlugin: typeof import("../src/main").MynaSyncPlugin;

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

    ({ MynaSyncPlugin } = require("../src/main"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  function installTimerSpy() {
    let nextId = 100;
    const activeTimers = new Map<number, { fn: () => void; ms: number }>();
    const setCalls: number[] = [];
    const clearCalls: number[] = [];
    let maxConcurrent = 0;

    (globalThis as Record<string, unknown>).window = {
      setInterval: (fn: () => void, ms: number): number => {
        const id = nextId++;
        activeTimers.set(id, { fn, ms });
        setCalls.push(ms);
        if (activeTimers.size > maxConcurrent) {
          maxConcurrent = activeTimers.size;
        }
        return id;
      },
      clearInterval: (id: number): void => {
        clearCalls.push(id);
        activeTimers.delete(id);
      },
    };

    return {
      activeTimers,
      setCalls,
      clearCalls,
      getMaxConcurrent: () => maxConcurrent,
    };
  }

  function createTestPlugin(autoRunEveryMilliseconds = -1) {
    const plugin = new MynaSyncPlugin({} as never, {} as never);
    plugin.syncRun = async () => {};
    plugin.settings = {
      ...plugin.settings,
      autoRunEveryMilliseconds,
    };
    plugin.app = {
      workspace: {
        onLayoutReady: (cb: () => void) => cb(),
      },
    } as never;
    return plugin;
  }

  it("replaces previous interval and clears on -1 when rescheduling 1 min -> 5 min -> 10 min -> not set", () => {
    const spy = installTimerSpy();
    const plugin = createTestPlugin();

    plugin.rescheduleAutoSync(60_000);
    assert.equal(spy.activeTimers.size, 1);
    assert.ok(plugin.autoRunIntervalID !== undefined);

    plugin.rescheduleAutoSync(300_000);
    assert.equal(spy.activeTimers.size, 1);
    assert.equal(spy.clearCalls.length, 1);

    plugin.rescheduleAutoSync(600_000);
    assert.equal(spy.activeTimers.size, 1);
    assert.equal(spy.clearCalls.length, 2);

    plugin.rescheduleAutoSync(-1);
    assert.equal(spy.activeTimers.size, 0);
    assert.equal(plugin.autoRunIntervalID, undefined);
    assert.equal(spy.clearCalls.length, 3);
    assert.equal(spy.getMaxConcurrent(), 1);
    assert.deepEqual(spy.setCalls, [60_000, 300_000, 600_000]);
  });

  it("enableAutoSyncIfSet schedules via rescheduleAutoSync when layout is ready", () => {
    const spy = installTimerSpy();
    const plugin = createTestPlugin(300_000);

    plugin.enableAutoSyncIfSet();
    assert.equal(spy.activeTimers.size, 1);
    assert.deepEqual(spy.setCalls, [300_000]);

    // Calling enableAutoSyncIfSet again should not leak a duplicate timer
    plugin.settings.autoRunEveryMilliseconds = 60_000;
    plugin.enableAutoSyncIfSet();
    assert.equal(spy.activeTimers.size, 1);
    assert.deepEqual(spy.setCalls, [300_000, 60_000]);
  });

  it("setStatusBarVisible toggles live without leaking 30s intervals or duplicate elements", () => {
    const spy = installTimerSpy();
    const plugin = createTestPlugin();
    let syncManualCalls = 0;
    plugin.syncRun = async (source) => {
      if (source === "manual") {
        syncManualCalls++;
      }
    };
    plugin.registerInterval = (id: number) => id;

    let createdCount = 0;
    let removedCount = 0;
    const classes: string[] = [];
    const listeners: Record<string, Array<() => void>> = {};

    (
      plugin as unknown as { addStatusBarItem: () => unknown }
    ).addStatusBarItem = () => {
      createdCount++;
      return {
        addClass: (cls: string) => {
          classes.push(cls);
        },
        addEventListener: (ev: string, cb: () => void) => {
          listeners[ev] = listeners[ev] ?? [];
          listeners[ev].push(cb);
        },
        createEl: () => ({
          setAttribute: () => {},
          setText: () => {},
        }),
        remove: () => {
          removedCount++;
        },
      };
    };

    plugin.setStatusBarVisible(true);
    assert.equal(createdCount, 1);
    assert.equal(spy.activeTimers.size, 1);
    assert.ok(classes.includes("mod-clickable"));

    // Simulate click
    for (const cb of listeners.click ?? []) {
      cb();
    }
    assert.equal(syncManualCalls, 1);

    // Repeated toggles off/on must not leak timers or duplicate items
    plugin.setStatusBarVisible(false);
    assert.equal(removedCount, 1);
    assert.equal(spy.activeTimers.size, 0);
    assert.equal(plugin.statusBarElement, undefined);

    plugin.setStatusBarVisible(true);
    plugin.setStatusBarVisible(false);
    plugin.setStatusBarVisible(true);
    assert.equal(spy.activeTimers.size, 1);
    assert.equal(spy.getMaxConcurrent(), 1);
  });
});
