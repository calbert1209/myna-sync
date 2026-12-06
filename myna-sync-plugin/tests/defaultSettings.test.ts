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

const FORBIDDEN_S3_KEYS = [
  "reverseProxyNoSignUrl",
  "generateFolderObject",
  "s3SecretAccessKey",
] as const;

describe("DEFAULT_SETTINGS tests", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let DEFAULT_SETTINGS: MynaSyncPluginSettings;
  let DEFAULT_S3_CONFIG: typeof import("../src/fsS3").DEFAULT_S3_CONFIG;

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

    ({ DEFAULT_SETTINGS } = require("../src/main"));
    ({ DEFAULT_S3_CONFIG } = require("../src/fsS3"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  it("should default serviceType to 's3'", () => {
    assert.equal(DEFAULT_SETTINGS.serviceType, "s3");
  });

  it("should initialize s3 with DEFAULT_S3_CONFIG", () => {
    assert.deepEqual(DEFAULT_SETTINGS.s3, DEFAULT_S3_CONFIG);
  });

  it("should default encryptionMethod to 'openssl-base64'", () => {
    assert.equal(DEFAULT_SETTINGS.encryptionMethod, "openssl-base64");
  });

  it("should not contain any non-S3, pro/, or removed settings keys", () => {
    for (const key of FORBIDDEN_BACKEND_AND_PRO_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key),
        false,
        `DEFAULT_SETTINGS should not contain key "${key}"`
      );
    }
    for (const key of FORBIDDEN_S3_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS.s3, key),
        false,
        `DEFAULT_SETTINGS.s3 should not contain key "${key}"`
      );
    }
    assert.equal(DEFAULT_SETTINGS.s3.remotePrefix, "");
    assert.equal(DEFAULT_SETTINGS.s3.s3SecretAccessKeySecretId, "");
    assert.equal(DEFAULT_SETTINGS.passwordSecretId, "");
  });
});
