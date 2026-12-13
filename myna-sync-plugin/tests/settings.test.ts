import { strict as assert } from "assert";
import fs from "fs";
import Module from "module";
import path from "path";
import { JSDOM } from "jsdom";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type { MynaSyncPluginSettings } from "../src/baseTypes";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
}

type RequestHandler = (
  req: RequestUrlParam
) => Promise<Partial<RequestUrlResponse>> | Partial<RequestUrlResponse>;

interface StubText {
  value: string;
  placeholder: string;
  inputEl: { type: string; rows: number; cols: number; addClass: () => void };
  setPlaceholder(p: string): StubText;
  setValue(v: string): StubText;
  onChange(cb: (v: string) => unknown): StubText;
  triggerChange(v: string): Promise<void>;
}

interface StubDropdown {
  value: string;
  options: Array<{ value: string; label: string }>;
  selectEl: HTMLElement;
  addOption(value: string, label: string): StubDropdown;
  setValue(value: string): StubDropdown;
  onChange(cb: (v: string) => unknown): StubDropdown;
  triggerChange(v: string): Promise<void>;
}

interface StubButton {
  text: string;
  cta: boolean;
  setButtonText(t: string): StubButton;
  setCta(): StubButton;
  onClick(cb: () => unknown): StubButton;
  triggerClick(): Promise<void>;
}

interface StubSecret {
  value: string;
  setValue(v: string): StubSecret;
  onChange(cb: (v: string | null) => unknown): StubSecret;
  triggerChange(v: string | null): Promise<void>;
}

interface StubSlider {
  value: number;
  sliderEl: { step: string };
  triggerChange: (value: number) => Promise<void>;
}

interface StubToggle {
  value: boolean;
  triggerChange: (value: boolean) => Promise<void>;
}

interface StubSettingRecord {
  name: string;
  desc: string | DocumentFragment;
  texts: StubText[];
  dropdowns: StubDropdown[];
  buttons: StubButton[];
  secrets: StubSecret[];
  sliders: StubSlider[];
  toggles: StubToggle[];
}

function attachObsidianDomHelpers(doc: Document, proto: any): void {
  proto.empty = function (this: HTMLElement) {
    while (this.firstChild) {
      this.removeChild(this.firstChild);
    }
  };
  proto.createEl = function (
    this: HTMLElement,
    tag: string,
    attrs?: { text?: string; cls?: string; href?: string }
  ): HTMLElement {
    const el = doc.createElement(tag);
    if (attrs?.text !== undefined) {
      el.textContent = attrs.text;
    }
    if (attrs?.cls) {
      el.className = attrs.cls;
    }
    if (attrs?.href) {
      el.setAttribute("href", attrs.href);
    }
    this.appendChild(el);
    return el;
  };
  proto.addClass = function (this: HTMLElement, cls: string) {
    this.classList.add(cls);
  };
  proto.removeClass = function (this: HTMLElement, cls: string) {
    this.classList.remove(cls);
  };
  proto.setText = function (this: HTMLElement, text: string) {
    this.textContent = text;
  };
}

describe("settings UI and vault management", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let origDocument: unknown;
  let origWindow: unknown;
  let dom: JSDOM;

  let settingsModule: typeof import("../src/settings");
  let I18nClass: typeof import("../src/i18n").I18n;

  const notices: string[] = [];
  const recordedRequests: RecordedRequest[] = [];
  let settingRecords: StubSettingRecord[] = [];
  let openedModals: Array<{ modal: any; closed: boolean }> = [];
  let activeHandler: RequestHandler = async () => ({
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    text: "",
    json: {},
  });

  const cachedSrcModulesToReset = [
    "../src/settings",
    "../src/fsRemote",
    "../src/fsGetter",
    "../src/i18n",
    "../src/misc",
    "../src/localdb",
  ];

  const clearCachedSrcModules = () => {
    for (const rel of cachedSrcModulesToReset) {
      try {
        const resolved = require.resolve(rel);
        delete require.cache[resolved];
      } catch {
        // Ignore if not resolved
      }
    }
  };

  before(() => {
    origDocument = (globalThis as Record<string, unknown>).document;
    origWindow = (globalThis as Record<string, unknown>).window;
    dom = new JSDOM("<!doctype html><html><body></body></html>");
    attachObsidianDomHelpers(
      dom.window.document,
      dom.window.HTMLElement.prototype
    );
    (globalThis as Record<string, unknown>).document = dom.window.document;
    (globalThis as Record<string, unknown>).window = dom.window;

    class StubModal {
      app: unknown;
      contentEl: HTMLElement;
      constructor(app: unknown) {
        this.app = app;
        this.contentEl = dom.window.document.createElement("div");
      }
      open() {
        openedModals.push({ modal: this, closed: false });
        (this as unknown as { onOpen: () => void }).onOpen();
      }
      close() {
        for (const entry of openedModals) {
          if (entry.modal === this) {
            entry.closed = true;
          }
        }
        (this as unknown as { onClose: () => void }).onClose();
      }
    }

    class StubNotice {
      constructor(message: string) {
        notices.push(message);
      }
    }

    class StubPluginSettingTab {
      app: unknown;
      plugin: unknown;
      containerEl: HTMLElement;
      constructor(app: unknown, plugin: unknown) {
        this.app = app;
        this.plugin = plugin;
        this.containerEl = dom.window.document.createElement("div");
      }
      hide() {}
    }

    class StubSecretComponent {
      value = "";
      private cb?: (val: string | null) => unknown;
      setValue(v: string) {
        this.value = v;
        return this;
      }
      onChange(cb: (v: string | null) => unknown) {
        this.cb = cb;
        return this;
      }
      async triggerChange(v: string | null) {
        this.value = v ?? "";
        await this.cb?.(v);
      }
    }

    class StubSetting {
      settingEl: HTMLElement;
      private record: StubSettingRecord;
      constructor(containerEl: HTMLElement) {
        this.settingEl = dom.window.document.createElement("div");
        containerEl.appendChild(this.settingEl);
        this.record = {
          name: "",
          desc: "",
          texts: [],
          dropdowns: [],
          buttons: [],
          secrets: [],
          sliders: [],
          toggles: [],
        };
        settingRecords.push(this.record);
      }
      setName(name: string) {
        this.record.name = name;
        return this;
      }
      setDesc(desc: string | DocumentFragment) {
        this.record.desc = desc;
        return this;
      }
      setClass(_cls: string) {
        return this;
      }
      addText(cb: (t: StubText) => unknown) {
        let changeCb: ((v: string) => unknown) | undefined;
        const text: StubText = {
          value: "",
          placeholder: "",
          inputEl: {
            type: "text",
            rows: 1,
            cols: 1,
            addClass: () => {},
          },
          setPlaceholder(p: string) {
            this.placeholder = p;
            return this;
          },
          setValue(v: string) {
            this.value = v;
            return this;
          },
          onChange(fn: (v: string) => unknown) {
            changeCb = fn;
            return this;
          },
          async triggerChange(v: string) {
            this.value = v;
            await changeCb?.(v);
          },
        };
        this.record.texts.push(text);
        cb(text);
        return this;
      }
      addTextArea(cb: (t: StubText) => unknown) {
        return this.addText(cb);
      }
      addDropdown(cb: (d: StubDropdown) => unknown) {
        let changeCb: ((v: string) => unknown) | undefined;
        const selectEl = dom.window.document.createElement("select");
        const dropdown: StubDropdown = {
          value: "",
          options: [],
          selectEl,
          addOption(value: string, label: string) {
            this.options.push({ value, label });
            const opt = dom.window.document.createElement("option");
            opt.value = value;
            opt.textContent = label;
            selectEl.appendChild(opt);
            return this;
          },
          setValue(value: string) {
            this.value = value;
            selectEl.value = value;
            return this;
          },
          onChange(fn: (v: string) => unknown) {
            changeCb = fn;
            return this;
          },
          async triggerChange(v: string) {
            this.value = v;
            selectEl.value = v;
            await changeCb?.(v);
          },
        };
        const origRemoveChild = selectEl.removeChild.bind(selectEl);
        selectEl.removeChild = <T extends Node>(child: T): T => {
          dropdown.options = [];
          return origRemoveChild(child);
        };
        this.record.dropdowns.push(dropdown);
        cb(dropdown);
        return this;
      }
      addButton(cb: (b: StubButton) => unknown) {
        let clickCb: (() => unknown) | undefined;
        const btn: StubButton = {
          text: "",
          cta: false,
          setButtonText(t: string) {
            this.text = t;
            return this;
          },
          setCta() {
            this.cta = true;
            return this;
          },
          onClick(fn: () => unknown) {
            clickCb = fn;
            return this;
          },
          async triggerClick() {
            await clickCb?.();
          },
        };
        this.record.buttons.push(btn);
        cb(btn);
        return this;
      }
      addToggle(cb: (t: any) => unknown) {
        let changeCb: ((v: boolean) => unknown) | undefined;
        const toggle = {
          value: false,
          setValue(v: boolean) {
            this.value = v;
            return this;
          },
          onChange(fn: (v: boolean) => unknown) {
            changeCb = fn;
            return this;
          },
          async triggerChange(v: boolean) {
            this.value = v;
            await changeCb?.(v);
          },
        };
        this.record.toggles.push(toggle);
        cb(toggle);
        return this;
      }
      addSlider(cb: (s: any) => unknown) {
        let changeCb: ((v: number) => unknown) | undefined;
        const slider = {
          value: 0,
          sliderEl: { step: "5" },
          setLimits(_min: number, _max: number, step: number) {
            this.sliderEl.step = String(step);
            return this;
          },
          setValue(v: number) {
            this.value = v;
            return this;
          },
          setDynamicTooltip() {
            return this;
          },
          onChange(fn: (v: number) => unknown) {
            changeCb = fn;
            return this;
          },
          async triggerChange(v: number) {
            this.value = v;
            await changeCb?.(v);
          },
        };
        this.record.sliders.push(slider);
        cb(slider);
        return this;
      }
      addComponent(cb: (el: HTMLElement) => unknown) {
        const el = dom.window.document.createElement("div");
        const comp = cb(el);
        if (comp instanceof StubSecretComponent) {
          this.record.secrets.push(comp as unknown as StubSecret);
        }
        return this;
      }
    }

    const obsidianStub = {
      Modal: StubModal,
      Notice: StubNotice,
      Platform: {
        isAndroidApp: false,
        isIosApp: false,
        isMobile: false,
        isMobileApp: false,
        isDesktop: true,
        isDesktopApp: true,
      },
      Plugin: class Plugin {},
      PluginSettingTab: StubPluginSettingTab,
      SecretComponent: StubSecretComponent,
      Setting: StubSetting,
      moment: {
        locale: () => "en",
      },
      requireApiVersion: (_version: string) => true,
      requestUrl: async (
        param: RequestUrlParam
      ): Promise<RequestUrlResponse> => {
        recordedRequests.push({
          url: param.url,
          method: param.method ?? "GET",
          headers: { ...(param.headers ?? {}) },
          body: param.body,
        });
        const res = await activeHandler(param);
        return {
          status: res.status ?? 200,
          headers: res.headers ?? {},
          arrayBuffer: res.arrayBuffer ?? new ArrayBuffer(0),
          text: res.text ?? "",
          json: res.json ?? {},
        };
      },
    };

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

    clearCachedSrcModules();
    settingsModule = require("../src/settings");
    ({ I18n: I18nClass } = require("../src/i18n"));
  });

  after(() => {
    clearCachedSrcModules();
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
    (globalThis as Record<string, unknown>).document = origDocument;
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  beforeEach(() => {
    notices.length = 0;
    recordedRequests.length = 0;
    settingRecords = [];
    openedModals = [];
    activeHandler = async () => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      text: "",
      json: {},
    });
  });

  function createHarness(
    settingOverrides: Partial<MynaSyncPluginSettings> = {},
    secrets: Record<string, string> = {
      "myna-token": "secret-bearer-token",
      "e2ee-pass": "my-secret-pass",
    }
  ) {
    let savedCount = 0;
    const settings: MynaSyncPluginSettings = {
      serviceType: "myna",
      remote: {
        endpointUrl: "https://sync.example.com",
        authTokenSecretId: "myna-token",
        vaultId: "",
      },
      passwordSecretId: "",
      encryptionMethod: "unknown",
      ...settingOverrides,
    };

    const app = {
      secretStorage: {
        getSecret(id: string): string | null {
          return Object.prototype.hasOwnProperty.call(secrets, id)
            ? secrets[id]
            : null;
        },
      },
      vault: {
        getName: () => "LocalVault",
      },
    };

    const plugin = {
      settings,
      i18n: new I18nClass("en", async () => {}),
      db: {} as unknown,
      vaultRandomID: "vault-rand-1",
      saveSettings: async () => {
        savedCount += 1;
      },
      syncRun: async () => {},
      rescheduleAutoSync: (_intervalMs: number) => {},
      updateLastSyncMsg: () => {},
      getVaultBasePath: () => "/tmp/vault",
      registerInterval: () => 0,
      unload: () => {},
    };

    return {
      app,
      plugin,
      getSavedCount: () => savedCount,
    };
  }

  function findSetting(name: string): StubSettingRecord {
    const found = settingRecords.find((s) => s.name === name);
    assert.ok(found, `Expected setting "${name}" to be rendered`);
    return found;
  }

  it("should export MynaSyncSettingTab, CreateVaultModal, and isValidVaultId with zero S3 exports or references", () => {
    assert.equal(typeof settingsModule.MynaSyncSettingTab, "function");
    assert.equal(typeof settingsModule.CreateVaultModal, "function");
    assert.equal(typeof settingsModule.isValidVaultId, "function");

    const rawMod = settingsModule as unknown as Record<string, unknown>;
    assert.equal("S3_PRESET_DEFAULTS" in rawMod, false);
    assert.equal("applyS3Preset" in rawMod, false);
    assert.equal("ChangeS3RemotePrefixModal" in rawMod, false);
    assert.equal("S3PresetDefaults" in rawMod, false);

    const srcText = fs.readFileSync(
      path.resolve(__dirname, "..", "src", "settings.ts"),
      "utf8"
    );
    for (const forbidden of [
      "S3Config",
      "S3PresetType",
      "./fsS3",
      "S3_PRESET_DEFAULTS",
      "applyS3Preset",
      "ChangeS3RemotePrefixModal",
      "s3Endpoint",
      "s3Region",
      "s3AccessKeyID",
      "s3BucketName",
      "forcePathStyle",
      "partsConcurrency",
      "useAccurateMTime",
      "bypassCorsLocally",
      "remotePrefix",
    ]) {
      assert.equal(
        srcText.includes(forbidden),
        false,
        `src/settings.ts must not reference "${forbidden}"`
      );
    }
  });

  it("should validate vault IDs using isValidVaultId", () => {
    const { isValidVaultId } = settingsModule;

    assert.equal(isValidVaultId("default"), true);
    assert.equal(isValidVaultId("work_notes-2026"), true);
    assert.equal(isValidVaultId("A"), true);
    assert.equal(isValidVaultId("a".repeat(64)), true);

    assert.equal(isValidVaultId(""), false);
    assert.equal(isValidVaultId("a".repeat(65)), false);
    assert.equal(isValidVaultId("has space"), false);
    assert.equal(isValidVaultId("bad/slash"), false);
    assert.equal(isValidVaultId("bad.dot"), false);
    assert.equal(isValidVaultId(" default "), false);
  });

  it("should bind endpoint URL, bearer token SecretComponent, encryption password SecretComponent, and safely initialize missing remote config", async () => {
    const harness = createHarness({
      remote: undefined as unknown as MynaSyncPluginSettings["remote"],
    });
    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    assert.ok(harness.plugin.settings.remote);

    const endpointSetting = findSetting("Server Endpoint URL");
    await endpointSetting.texts[0].triggerChange("  https://myna.test/  ");
    assert.equal(
      harness.plugin.settings.remote.endpointUrl,
      "https://myna.test/"
    );

    const tokenSetting = findSetting("Bearer Access Token");
    await tokenSetting.secrets[0].triggerChange(" myna-token ");
    assert.equal(
      harness.plugin.settings.remote.authTokenSecretId,
      "myna-token"
    );

    const passwordSetting = findSetting("Encryption Password");
    await passwordSetting.secrets[0].triggerChange("e2ee-pass");
    const passwordModal = openedModals.at(-1)?.modal;
    assert.ok(passwordModal instanceof settingsModule.ChangePasswordModal);
    await passwordModal.checkPromise;
    const switchBtn = settingRecords
      .flatMap((r) => r.buttons)
      .find((b) => b.text.startsWith("Switch Password Only"));
    assert.ok(switchBtn, "Switch Password Only button should exist");
    await switchBtn.triggerClick();
    assert.equal(harness.plugin.settings.passwordSecretId, "e2ee-pass");
    assert.equal(harness.plugin.settings.encryptionMethod, "openssl-base64");

    await passwordSetting.secrets[0].triggerChange(null);
    const clearModal = openedModals.at(-1)?.modal;
    assert.ok(clearModal instanceof settingsModule.ChangePasswordModal);
    await clearModal.checkPromise;
    const clearSwitchBtn = settingRecords
      .flatMap((r) => r.buttons)
      .filter((b) => b.text.startsWith("Switch Password Only"))
      .at(-1);
    assert.ok(
      clearSwitchBtn,
      "Switch Password Only button should exist for clearing"
    );
    await clearSwitchBtn.triggerClick();
    assert.equal(harness.plugin.settings.passwordSecretId, "");
    assert.equal(harness.plugin.settings.encryptionMethod, "unknown");

    assert.equal(harness.getSavedCount(), 4);
  });

  it("should default vault dropdown to 'default', refresh vaults from server, auto-select when empty, and update vaultId on change", async () => {
    const harness = createHarness();
    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    const vaultSetting = findSetting("Remote Vault");
    const dropdown = vaultSetting.dropdowns[0];
    const refreshBtn = vaultSetting.buttons[0];

    assert.equal(dropdown.value, "default");
    assert.deepEqual(
      dropdown.options.map((o) => o.value),
      ["default"]
    );

    activeHandler = async (req) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, "https://sync.example.com/v1/vaults");
      assert.equal(req.headers?.Authorization, "Bearer secret-bearer-token");
      const text = JSON.stringify({
        vaults: [
          { id: "work", createdAt: "2026-12-06T00:00:00Z" },
          { id: "personal", createdAt: "2026-12-06T00:01:00Z" },
        ],
      });
      return { status: 200, text };
    };

    await refreshBtn.triggerClick();

    assert.deepEqual(
      dropdown.options.map((o) => o.value),
      ["work", "personal"]
    );
    assert.equal(harness.plugin.settings.remote.vaultId, "work");
    assert.equal(dropdown.value, "work");
    assert.equal(harness.getSavedCount(), 1);

    await dropdown.triggerChange("personal");
    assert.equal(harness.plugin.settings.remote.vaultId, "personal");
    assert.equal(harness.getSavedCount(), 2);
  });

  it("should validate and create a new vault via CreateVaultModal and refresh the vault dropdown", async () => {
    const harness = createHarness();
    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    const vaultSetting = findSetting("Remote Vault");
    const dropdown = vaultSetting.dropdowns[0];
    const createBtn = vaultSetting.buttons[1];

    const recordsBeforeModal = settingRecords.length;
    await createBtn.triggerClick();

    assert.equal(openedModals.length, 1);
    const modalRecords = settingRecords.slice(recordsBeforeModal);
    const inputSetting = modalRecords.find((r) => r.texts.length > 0);
    const actionSetting = modalRecords.find((r) => r.buttons.length === 2);
    assert.ok(inputSetting);
    assert.ok(actionSetting);
    assert.equal(inputSetting.texts[0].placeholder, "Enter vault name");
    assert.equal(actionSetting.buttons[0].text, "Create");

    // Invalid slug should be rejected locally without hitting the network
    const requestsBeforeCreate = recordedRequests.length;
    await inputSetting.texts[0].triggerChange("bad/vault");
    await actionSetting.buttons[0].triggerClick();
    assert.equal(recordedRequests.length, requestsBeforeCreate);
    assert.equal(openedModals[0].closed, false);
    assert.equal(harness.getSavedCount(), 0);

    // Valid slug should POST /v1/vaults, persist vaultId, close modal, and refresh dropdown
    activeHandler = async (req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/vaults")) {
        assert.deepEqual(JSON.parse(String(req.body)), { id: "research-01" });
        return {
          status: 201,
          text: JSON.stringify({
            id: "research-01",
            createdAt: "2026-12-06T00:00:00Z",
          }),
        };
      }
      if (req.method === "GET" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 200,
          text: JSON.stringify({
            vaults: [
              { id: "default", createdAt: "2026-12-06T00:00:00Z" },
              { id: "research-01", createdAt: "2026-12-06T00:02:00Z" },
            ],
          }),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await inputSetting.texts[0].triggerChange("research-01");
    await actionSetting.buttons[0].triggerClick();

    assert.equal(openedModals[0].closed, true);
    assert.equal(harness.plugin.settings.remote.vaultId, "research-01");
    assert.equal(dropdown.value, "research-01");
    assert.ok(dropdown.options.some((o) => o.value === "research-01"));
    assert.equal(harness.getSavedCount(), 1);
  });

  it("should report connectivity success and failure via Check Connectivity button", async () => {
    const harness = createHarness({
      remote: {
        endpointUrl: "https://sync.example.com",
        authTokenSecretId: "myna-token",
        vaultId: "default",
      },
    });
    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    const checkSetting = findSetting("Check Connectivity");
    const checkBtn = checkSetting.buttons[0];

    let storedBody = new ArrayBuffer(0);
    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/me")) {
        return { status: 200, text: JSON.stringify({ userId: "alice" }) };
      }
      if (req.method === "GET" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 200,
          text: JSON.stringify({ vaults: [{ id: "default", createdAt: "" }] }),
        };
      }
      if (req.method === "PUT" && req.url.includes("/objects/content")) {
        storedBody = req.body as ArrayBuffer;
        return {
          status: 200,
          text: JSON.stringify({ key: "k", size: storedBody.byteLength }),
        };
      }
      if (req.method === "HEAD" && req.url.includes("/objects?key=")) {
        return {
          status: 200,
          headers: { "Content-Length": `${storedBody.byteLength}` },
        };
      }
      if (req.method === "GET" && req.url.includes("/objects/content")) {
        return { status: 200, arrayBuffer: storedBody };
      }
      if (req.method === "DELETE" && req.url.includes("/objects?key=")) {
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await checkBtn.triggerClick();
    assert.ok(
      notices.includes(
        "Connected to the Myna Sync server and vault successfully."
      )
    );

    notices.length = 0;
    activeHandler = async () => ({
      status: 401,
      text: JSON.stringify({ code: "UNAUTHORIZED", message: "bad token" }),
    });

    await checkBtn.triggerClick();
    assert.ok(
      notices.includes("Failed to connect to the Myna Sync server or vault.")
    );
    assert.ok(notices.some((n) => n.includes("401")));
  });

  it("should surface keep_both as default in Conflict Action dropdown alongside keep_newer and keep_larger", async () => {
    const { app, plugin, getSavedCount } = createHarness();
    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const conflictSetting = findSetting("Action For Conflict");
    const dropdown = conflictSetting.dropdowns[0];
    assert.ok(dropdown, "Conflict Action dropdown should exist");

    assert.deepEqual(
      dropdown.options.map((o) => o.value),
      ["keep_both", "keep_newer", "keep_larger"]
    );
    assert.equal(dropdown.value, "keep_both");

    await dropdown.triggerChange("keep_newer");
    assert.equal(plugin.settings.conflictAction, "keep_newer");
    assert.equal(getSavedCount(), 1);
  });

  it("should delegate auto-run schedule changes to plugin.rescheduleAutoSync without leaking intervals", async () => {
    const { app, plugin, getSavedCount } = createHarness();
    const rescheduleCalls: number[] = [];
    plugin.rescheduleAutoSync = (intervalMs: number) => {
      rescheduleCalls.push(intervalMs);
    };

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const autoRunSetting = findSetting("Schedule For Auto Run");
    const dropdown = autoRunSetting.dropdowns[0];
    assert.ok(dropdown, "Schedule For Auto Run dropdown should exist");

    await dropdown.triggerChange(`${1000 * 60 * 1}`);
    await dropdown.triggerChange(`${1000 * 60 * 5}`);
    await dropdown.triggerChange(`${1000 * 60 * 10}`);
    await dropdown.triggerChange("-1");

    assert.deepEqual(rescheduleCalls, [60_000, 300_000, 600_000, -1]);
    assert.equal(plugin.settings.autoRunEveryMilliseconds, -1);
    assert.equal(getSavedCount(), 4);
  });

  it("should intercept Encryption Password change with ChangePasswordModal and roll back SecretComponent and settings on cancel", async () => {
    const { app, plugin, getSavedCount } = createHarness({
      passwordSecretId: "old-pass-secret",
      encryptionMethod: "openssl-base64",
    });

    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 200,
          text: JSON.stringify({ vaults: [{ id: "default", createdAt: "" }] }),
        };
      }
      if (req.method === "GET" && req.url.includes("/objects")) {
        return {
          status: 200,
          text: JSON.stringify({
            objects: [{ key: "abc", size: 10 }],
            truncated: false,
          }),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const passwordSetting = findSetting("Encryption Password");
    const secretComp = passwordSetting.secrets[0];
    assert.ok(secretComp, "Encryption Password SecretComponent should exist");
    assert.equal(secretComp.value, "old-pass-secret");

    await secretComp.triggerChange("new-pass-secret");

    // Must not persist immediately
    assert.equal(plugin.settings.passwordSecretId, "old-pass-secret");
    assert.equal(plugin.settings.encryptionMethod, "openssl-base64");
    assert.equal(getSavedCount(), 0);

    // ChangePasswordModal should be open
    assert.equal(openedModals.length, 1);
    const modal = openedModals[0].modal;
    assert.ok(modal instanceof settingsModule.ChangePasswordModal);
    await modal.checkPromise;

    const cancelBtn = settingRecords
      .flatMap((r) => r.buttons)
      .find((b) => b.text === "Cancel");
    assert.ok(cancelBtn, "Cancel button should exist in ChangePasswordModal");

    await cancelBtn.triggerClick();

    assert.equal(openedModals[0].closed, true);
    assert.equal(secretComp.value, "old-pass-secret");
    assert.equal(plugin.settings.passwordSecretId, "old-pass-secret");
    assert.equal(plugin.settings.encryptionMethod, "openssl-base64");
    assert.equal(getSavedCount(), 0);
  });

  it("should warn cleanly in ChangePasswordModal when server endpoint or token is unconfigured", async () => {
    const { app, plugin } = createHarness({
      remote: {
        endpointUrl: "",
        authTokenSecretId: "",
        vaultId: "default",
      },
      passwordSecretId: "",
      encryptionMethod: "unknown",
    });

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const passwordSetting = findSetting("Encryption Password");
    await passwordSetting.secrets[0].triggerChange("e2ee-pass");

    assert.equal(openedModals.length, 1);
    const modal = openedModals[0].modal as InstanceType<
      typeof settingsModule.ChangePasswordModal
    >;
    await modal.checkPromise;

    // Should not attempt any HTTP requests when unconfigured
    assert.equal(recordedRequests.length, 0);

    const statusText =
      modal.contentEl.querySelector(".myna-sync-modal-status")?.textContent ??
      "";
    assert.ok(
      statusText.toLowerCase().includes("could not be checked"),
      `Expected unconfigured warning in status text, got: ${statusText}`
    );
  });

  it("should wipe remote vault, recreate vault marker, clear local prevSync for current vault, save settings, and trigger sync", async () => {
    const { app, plugin, getSavedCount } = createHarness({
      remote: {
        endpointUrl: "https://sync.example.com",
        authTokenSecretId: "myna-token",
        vaultId: "work-vault",
      },
      passwordSecretId: "",
      encryptionMethod: "unknown",
    });

    const prevSyncStore = new Map<string, unknown>([
      ["vault-rand-1\tdefault\tNote.md", { key: "Note.md" }],
      ["vault-rand-1\tdefault\tOther.md", { key: "Other.md" }],
      ["other-vault-id\tdefault\tKeep.md", { key: "Keep.md" }],
    ]);
    plugin.db = {
      prevSyncRecordsTbl: {
        keys: async () => Array.from(prevSyncStore.keys()),
        removeItems: async (keys: string[]) => {
          for (const k of keys) {
            prevSyncStore.delete(k);
          }
        },
      },
    };

    let syncRunCount = 0;
    plugin.syncRun = async () => {
      syncRunCount += 1;
    };

    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 200,
          text: JSON.stringify({
            vaults: [{ id: "work-vault", createdAt: "" }],
          }),
        };
      }
      if (req.method === "GET" && req.url.includes("/objects")) {
        return {
          status: 200,
          text: JSON.stringify({
            objects: [{ key: "Note.md", size: 12 }],
            truncated: false,
          }),
        };
      }
      if (
        req.method === "DELETE" &&
        req.url.endsWith("/v1/vaults/work-vault")
      ) {
        return { status: 204 };
      }
      if (req.method === "POST" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 201,
          text: JSON.stringify({
            id: "work-vault",
            createdAt: "2026-12-11T00:00:00Z",
          }),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const passwordSetting = findSetting("Encryption Password");
    await passwordSetting.secrets[0].triggerChange("e2ee-pass");

    const modal = openedModals[0].modal as InstanceType<
      typeof settingsModule.ChangePasswordModal
    >;
    await modal.checkPromise;

    const wipeBtn = settingRecords
      .flatMap((r) => r.buttons)
      .find((b) => b.text === "Wipe Remote Vault & Switch Password");
    assert.ok(
      wipeBtn,
      "Wipe Remote Vault & Switch Password button should exist"
    );

    await wipeBtn.triggerClick();

    assert.equal(openedModals[0].closed, true);
    assert.equal(plugin.settings.passwordSecretId, "e2ee-pass");
    assert.equal(plugin.settings.encryptionMethod, "openssl-base64");
    assert.equal(getSavedCount(), 1);
    assert.equal(syncRunCount, 1);

    // prevSync for current vault cleared, other vault untouched
    assert.deepEqual(Array.from(prevSyncStore.keys()), [
      "other-vault-id\tdefault\tKeep.md",
    ]);

    // Verify DELETE then POST /v1/vaults
    const deleteIdx = recordedRequests.findIndex(
      (r) => r.method === "DELETE" && r.url.endsWith("/v1/vaults/work-vault")
    );
    const createIdx = recordedRequests.findIndex(
      (r) => r.method === "POST" && r.url.endsWith("/v1/vaults")
    );
    assert.ok(deleteIdx >= 0, "Expected DELETE /v1/vaults/work-vault");
    assert.ok(createIdx > deleteIdx, "Expected POST /v1/vaults after DELETE");
  });

  it("should switch password only without wiping remote vault or clearing prevSync", async () => {
    const { app, plugin, getSavedCount } = createHarness({
      remote: {
        endpointUrl: "https://sync.example.com",
        authTokenSecretId: "myna-token",
        vaultId: "work-vault",
      },
      passwordSecretId: "old-pass",
      encryptionMethod: "openssl-base64",
    });

    const prevSyncStore = new Map<string, unknown>([
      ["vault-rand-1\tdefault\tNote.md", { key: "Note.md" }],
    ]);
    plugin.db = {
      prevSyncRecordsTbl: {
        keys: async () => Array.from(prevSyncStore.keys()),
        removeItems: async (keys: string[]) => {
          for (const k of keys) {
            prevSyncStore.delete(k);
          }
        },
      },
    };

    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/vaults")) {
        return {
          status: 200,
          text: JSON.stringify({
            vaults: [{ id: "work-vault", createdAt: "" }],
          }),
        };
      }
      if (req.method === "GET" && req.url.includes("/objects")) {
        return {
          status: 200,
          text: JSON.stringify({
            objects: [{ key: "enc-key", size: 32 }],
            truncated: false,
          }),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const passwordSetting = findSetting("Encryption Password");
    await passwordSetting.secrets[0].triggerChange("e2ee-pass");

    const modal = openedModals[0].modal as InstanceType<
      typeof settingsModule.ChangePasswordModal
    >;
    await modal.checkPromise;

    const switchOnlyBtn = settingRecords
      .flatMap((r) => r.buttons)
      .find((b) => b.text === "Switch Password Only (Remote Already Matches)");
    assert.ok(
      switchOnlyBtn,
      "Switch Password Only (Remote Already Matches) button should exist"
    );

    await switchOnlyBtn.triggerClick();

    assert.equal(openedModals[0].closed, true);
    assert.equal(plugin.settings.passwordSecretId, "e2ee-pass");
    assert.equal(plugin.settings.encryptionMethod, "openssl-base64");
    assert.equal(getSavedCount(), 1);
    assert.equal(prevSyncStore.size, 1);
    assert.equal(
      recordedRequests.some((r) => r.method === "DELETE"),
      false
    );
  });

  it("should render SyncCryptoErrorModal with actionable explanation and open ChangePasswordModal on button click", async () => {
    const { app, plugin } = createHarness({
      passwordSecretId: "wrong-pass",
      encryptionMethod: "openssl-base64",
    });

    const modal = new settingsModule.SyncCryptoErrorModal(
      app as never,
      plugin as never,
      {
        title: "Encryption Password Mismatch or Mixed Remote State",
        message:
          "Decryption failed. The configured Encryption Password does not match the remote vault, or the remote vault contains mixed encrypted and unencrypted files.",
        cause: "wrong_password_or_mixed",
        rawMessage: "password_or_method_not_matched_or_remote_not_encrypted",
      }
    );
    modal.open();

    assert.equal(openedModals.length, 1);
    const heading = modal.contentEl.querySelector("h2")?.textContent ?? "";
    assert.ok(heading.includes("Encryption Password Mismatch"));
    const bodyText = modal.contentEl.textContent ?? "";
    assert.ok(bodyText.includes("Decryption failed"));

    const changeBtn = settingRecords
      .flatMap((r) => r.buttons)
      .find((b) => b.text === "Change Encryption Password");
    assert.ok(changeBtn, "Change Encryption Password button should exist");

    await changeBtn.triggerClick();
    assert.equal(openedModals[0].closed, true);
    assert.equal(openedModals.length, 2);
    assert.ok(
      openedModals[1].modal instanceof settingsModule.ChangePasswordModal
    );
    await (
      openedModals[1].modal as InstanceType<
        typeof settingsModule.ChangePasswordModal
      >
    ).checkPromise;

    const modalSecretComp = settingRecords.find(
      (r) => r.name === "New Encryption Password"
    )?.secrets[0];
    assert.ok(
      modalSecretComp,
      "ChangePasswordModal opened from SyncCryptoErrorModal should include a SecretComponent"
    );
    await modalSecretComp.triggerChange("e2ee-pass");
    const switchBtn = settingRecords
      .flatMap((r) => r.buttons)
      .filter((b) => b.text.startsWith("Switch Password Only"))
      .at(-1);
    assert.ok(switchBtn);
    await switchBtn.triggerClick();
    assert.equal(plugin.settings.passwordSecretId, "e2ee-pass");
  });

  it("should annotate Skip Large Files with serverMaxFileMB and warn when user threshold exceeds it, while treating 0 as unlimited", async () => {
    const { app, plugin } = createHarness({
      skipSizeLargerThan: -1,
    });
    (plugin as unknown as { serverMaxFileMB?: number }).serverMaxFileMB = 5;

    const tab = new settingsModule.MynaSyncSettingTab(
      app as never,
      plugin as never
    );
    tab.display();

    const readDesc = (setting: StubSettingRecord): string =>
      typeof setting.desc === "string"
        ? setting.desc
        : setting.desc.textContent ?? "";

    const skipSetting = findSetting("Skip Large Files");
    const descText = readDesc(skipSetting);
    assert.ok(
      descText.includes("Server limit: 5 MB"),
      `Expected "Server limit: 5 MB" in desc, got: ${descText}`
    );

    const dropdown = skipSetting.dropdowns[0];
    assert.ok(dropdown);

    // Selecting 10 MB (> 5 MB server limit) shows warning
    await dropdown.triggerChange(`${10 * 1000 * 1000}`);
    const descAfter10 = readDesc(skipSetting);
    assert.ok(
      descAfter10.toLowerCase().includes("exceeds") &&
        descAfter10.includes("5 MB"),
      `Expected mismatch warning for 10 MB vs 5 MB, got: ${descAfter10}`
    );

    // Selecting 1 MB (<= 5 MB) clears warning
    await dropdown.triggerChange(`${1 * 1000 * 1000}`);
    const descAfter1 = readDesc(skipSetting);
    assert.equal(descAfter1.toLowerCase().includes("exceeds"), false);
    assert.ok(descAfter1.includes("Server limit: 5 MB"));

    // serverMaxFileMB = 0 means unlimited -> no "0 MB" annotation or warning
    settingRecords = [];
    (plugin as unknown as { serverMaxFileMB?: number }).serverMaxFileMB = 0;
    plugin.settings.skipSizeLargerThan = 10 * 1000 * 1000;
    tab.display();

    const skipSettingUnlimited = findSetting("Skip Large Files");
    const unlimitedDesc = readDesc(skipSettingUnlimited);
    assert.equal(unlimitedDesc.includes("0 MB"), false);
    assert.equal(unlimitedDesc.toLowerCase().includes("exceeds"), false);
  });

  it("should render syncUnderscoreItems as toggle and preserve float protectModifyPercentage (12.5) in unified slider", async () => {
    const harness = createHarness();
    harness.plugin.settings.protectModifyPercentage = 12.5;
    harness.plugin.settings.syncUnderscoreItems = true;

    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    const underscoreSetting = findSetting("Sync _ Files Or Folders");
    assert.equal(underscoreSetting.dropdowns.length, 0);
    assert.equal(underscoreSetting.toggles.length, 1);
    assert.equal(underscoreSetting.toggles[0].value, true);

    await underscoreSetting.toggles[0].triggerChange(false);
    assert.equal(harness.plugin.settings.syncUnderscoreItems, false);

    const protectSettings = settingRecords.filter((r) =>
      r.name.includes("Modification Above Percentage")
    );
    assert.equal(protectSettings.length, 1);
    assert.equal(protectSettings[0].sliders.length, 1);
    assert.equal(protectSettings[0].sliders[0].value, 12.5);
    assert.equal(protectSettings[0].sliders[0].sliderEl.step, "any");
    assert.equal(harness.plugin.settings.protectModifyPercentage, 12.5);
  });

  it("should render Sync Direction with human presets and preserve exact SyncDirectionType enum values", async () => {
    const harness = createHarness();
    const tab = new settingsModule.MynaSyncSettingTab(
      harness.app as any,
      harness.plugin as any
    );
    tab.display();

    const dirSetting = findSetting("Sync Direction");
    assert.equal(dirSetting.name, "Sync Direction");
    assert.equal(dirSetting.name.toLowerCase().includes("experimental"), false);
    const dropdown = dirSetting.dropdowns[0];
    assert.ok(dropdown);
    assert.deepEqual(
      dropdown.options.map((o) => o.value),
      [
        "bidirectional",
        "incremental_push_only",
        "incremental_push_and_delete_only",
        "incremental_pull_only",
        "incremental_pull_and_delete_only",
      ]
    );
    assert.equal(dropdown.options[0].label, "Two-way sync (default)");

    await dropdown.triggerChange("incremental_push_and_delete_only");
    assert.equal(
      harness.plugin.settings.syncDirection,
      "incremental_push_and_delete_only"
    );
  });
});
