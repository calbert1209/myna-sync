import { strict as assert } from "assert";
import Module from "module";
import type { MynaSyncPluginSettings } from "../src/baseTypes";

const obsidianStub = {
  Plugin: class {},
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

const FORBIDDEN_BACKEND_AND_PRO_KEYS = [
  "s3",
  "webdav",
  "dropbox",
  "onedrive",
  "onedrivefull",
  "webdis",
  "googledrive",
  "box",
  "pcloud",
  "yandexdisk",
  "koofr",
  "azureblobstorage",
  "pro",
  "syncOnSaveAfterMilliseconds",
  "syncConfigDir",
  "syncBookmarks",
  "obfuscateSettingFile",
  "agreeToUseSyncV3",
  "password",
] as const;

describe("DEFAULT_SETTINGS tests", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let DEFAULT_SETTINGS: MynaSyncPluginSettings;
  let DEFAULT_REMOTE_CONFIG: typeof import("../src/baseTypes").DEFAULT_REMOTE_CONFIG;
  let MynaSyncPlugin: typeof import("../src/main").MynaSyncPlugin;

  before(() => {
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

    ({ DEFAULT_SETTINGS, MynaSyncPlugin } = require("../src/main"));
    ({ DEFAULT_REMOTE_CONFIG } = require("../src/baseTypes"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  it("should default serviceType to 'myna'", () => {
    assert.equal(DEFAULT_SETTINGS.serviceType, "myna");
  });

  it("should initialize remote with DEFAULT_REMOTE_CONFIG", () => {
    assert.deepEqual(DEFAULT_SETTINGS.remote, DEFAULT_REMOTE_CONFIG);
  });

  it("should default encryptionMethod to 'openssl-base64'", () => {
    assert.equal(DEFAULT_SETTINGS.encryptionMethod, "openssl-base64");
  });

  it("should not contain any legacy s3, pro/, or removed settings keys", () => {
    for (const key of FORBIDDEN_BACKEND_AND_PRO_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key),
        false,
        `DEFAULT_SETTINGS should not contain key "${key}"`
      );
    }
    assert.equal("s3" in DEFAULT_SETTINGS, false);
    assert.equal("authToken" in DEFAULT_SETTINGS.remote, false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        DEFAULT_SETTINGS.remote,
        "authToken"
      ),
      false
    );
    assert.equal(DEFAULT_SETTINGS.remote.endpointUrl, "");
    assert.equal(DEFAULT_SETTINGS.remote.authTokenSecretId, "");
    assert.equal(DEFAULT_SETTINGS.remote.vaultId, "");
    assert.equal(DEFAULT_SETTINGS.passwordSecretId, "");
  });

  it("loadSettings should force serviceType='myna', default remote, strip authToken, and drop legacy s3", async () => {
    let savedPayload: Record<string, unknown> | undefined;
    const pluginMock = {
      settings: undefined as unknown as MynaSyncPluginSettings,
      loadData: async () => ({
        serviceType: "s3",
        s3: { s3Endpoint: "https://legacy.example.com", s3BucketName: "old" },
        remote: {
          endpointUrl: "https://sync.example.com",
          authToken: "plaintext-token-to-strip",
        },
        password: "plaintext-password-to-strip",
      }),
      saveData: async (data: Record<string, unknown>) => {
        savedPayload = data;
      },
      saveSettings: MynaSyncPlugin.prototype.saveSettings,
    };

    await MynaSyncPlugin.prototype.loadSettings.call(pluginMock);

    assert.equal(pluginMock.settings.serviceType, "myna");
    assert.equal("s3" in pluginMock.settings, false);
    assert.equal("authToken" in pluginMock.settings.remote, false);
    assert.equal("password" in pluginMock.settings, false);
    assert.deepEqual(pluginMock.settings.remote, {
      endpointUrl: "https://sync.example.com",
      authTokenSecretId: "",
      vaultId: "",
    });
    assert.ok(savedPayload !== undefined);
    assert.equal("s3" in savedPayload!, false);
    assert.equal("password" in savedPayload!, false);
    assert.equal(
      "authToken" in (savedPayload!.remote as Record<string, unknown>),
      false
    );
  });

  it("should default conflictAction to 'keep_both' and preserve explicit 'keep_newer'/'keep_larger' on load", async () => {
    assert.equal(DEFAULT_SETTINGS.conflictAction, "keep_both");

    const loadWith = async (data: Record<string, unknown>) => {
      const pluginMock = {
        settings: undefined as unknown as MynaSyncPluginSettings,
        loadData: async () => data,
        saveData: async () => {},
        saveSettings: MynaSyncPlugin.prototype.saveSettings,
      };
      await MynaSyncPlugin.prototype.loadSettings.call(pluginMock);
      return pluginMock.settings.conflictAction;
    };

    assert.equal(await loadWith({}), "keep_both");
    assert.equal(
      await loadWith({ conflictAction: "keep_newer" }),
      "keep_newer"
    );
    assert.equal(
      await loadWith({ conflictAction: "keep_larger" }),
      "keep_larger"
    );
  });
});
