import { strict as assert } from "assert";
import Module from "module";
import type { S3Config, S3PresetType } from "../src/baseTypes";

const obsidianStub = {
  Modal: class Modal {},
  Notice: class Notice {},
  Platform: {
    isAndroidApp: false,
    isIosApp: false,
    isMobile: false,
    isMobileApp: false,
    isDesktop: true,
    isDesktopApp: true,
  },
  PluginSettingTab: class PluginSettingTab {},
  Setting: class Setting {},
  moment: {
    locale: () => "en",
  },
  requireApiVersion: (_version: string) => true,
  requestUrl: async () => ({
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    text: "",
    json: {},
  }),
};

function createBaseS3Config(overrides?: Partial<S3Config>): S3Config {
  return {
    s3Endpoint: "",
    s3Region: "",
    s3AccessKeyID: "AKIA_TEST_KEY",
    s3SecretAccessKey: "SECRET_TEST_KEY",
    s3BucketName: "my-obsidian-vault",
    partsConcurrency: 10,
    forcePathStyle: false,
    remotePrefix: "vault-prefix/",
    useAccurateMTime: true,
    reverseProxyNoSignUrl: "",
    generateFolderObject: false,
    bypassCorsLocally: true,
    ...overrides,
  };
}

describe("settings S3 provider presets", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let applyS3Preset: typeof import("../src/settings").applyS3Preset;
  let S3_PRESET_DEFAULTS: typeof import("../src/settings").S3_PRESET_DEFAULTS;
  let MynaSyncSettingTab: typeof import("../src/settings").MynaSyncSettingTab;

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

    ({
      applyS3Preset,
      S3_PRESET_DEFAULTS,
      MynaSyncSettingTab,
    } = require("../src/settings"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  it("should export MynaSyncSettingTab and preset defaults", () => {
    assert.equal(typeof MynaSyncSettingTab, "function");
    assert.deepEqual(Object.keys(S3_PRESET_DEFAULTS).sort(), [
      "aws",
      "b2",
      "minio",
      "r2",
    ]);
  });

  it("should populate AWS S3 preset defaults", () => {
    const base = createBaseS3Config();
    const updated = applyS3Preset(base, "aws");

    assert.equal(updated.preset, "aws");
    assert.equal(updated.s3Endpoint, "https://s3.amazonaws.com");
    assert.equal(updated.s3Region, "us-east-1");
    assert.equal(updated.forcePathStyle, false);
    assert.equal(updated.s3BucketName, base.s3BucketName);
    assert.equal(updated.s3AccessKeyID, base.s3AccessKeyID);
    assert.equal(updated.s3SecretAccessKey, base.s3SecretAccessKey);
  });

  it("should populate Cloudflare R2 preset defaults", () => {
    const base = createBaseS3Config();
    const updated = applyS3Preset(base, "r2");

    assert.equal(updated.preset, "r2");
    assert.ok(updated.s3Endpoint.includes("r2.cloudflarestorage.com"));
    assert.equal(updated.s3Region, "auto");
    assert.equal(updated.forcePathStyle, true);
  });

  it("should populate Backblaze B2 preset defaults", () => {
    const base = createBaseS3Config();
    const updated = applyS3Preset(base, "b2");

    assert.equal(updated.preset, "b2");
    assert.ok(updated.s3Endpoint.includes("backblazeb2.com"));
    assert.equal(updated.s3Region, "us-west-004");
    assert.equal(updated.forcePathStyle, false);
  });

  it("should populate MinIO preset defaults", () => {
    const base = createBaseS3Config();
    const updated = applyS3Preset(base, "minio");

    assert.equal(updated.preset, "minio");
    assert.equal(updated.s3Endpoint, "http://localhost:9000");
    assert.equal(updated.s3Region, "us-east-1");
    assert.equal(updated.forcePathStyle, true);
  });

  it("should preserve existing endpoint, region, and forcePathStyle for custom preset", () => {
    const customConfig = createBaseS3Config({
      s3Endpoint: "https://storage.custom.local:8443",
      s3Region: "eu-central-2",
      forcePathStyle: true,
    });
    const updated = applyS3Preset(customConfig, "custom");

    assert.equal(updated.preset, "custom");
    assert.equal(updated.s3Endpoint, "https://storage.custom.local:8443");
    assert.equal(updated.s3Region, "eu-central-2");
    assert.equal(updated.forcePathStyle, true);
  });

  it("should be pure and preserve custom overrides and non-preset S3Config fields", () => {
    const original = createBaseS3Config({
      s3Endpoint: "https://initial.example.com",
      s3Region: "ap-northeast-1",
      forcePathStyle: false,
      partsConcurrency: 15,
      remotePrefix: "notes/",
      useAccurateMTime: true,
      reverseProxyNoSignUrl: "proxy.example.com",
      generateFolderObject: true,
      bypassCorsLocally: false,
    });

    const withR2 = applyS3Preset(original, "r2");

    // Original object must not be mutated
    assert.equal(original.s3Endpoint, "https://initial.example.com");
    assert.equal(original.s3Region, "ap-northeast-1");
    assert.equal(original.forcePathStyle, false);
    assert.equal(original.preset, undefined);

    // Non-preset fields must remain intact
    assert.equal(withR2.s3AccessKeyID, original.s3AccessKeyID);
    assert.equal(withR2.s3SecretAccessKey, original.s3SecretAccessKey);
    assert.equal(withR2.s3BucketName, original.s3BucketName);
    assert.equal(withR2.partsConcurrency, 15);
    assert.equal(withR2.remotePrefix, "notes/");
    assert.equal(withR2.useAccurateMTime, true);
    assert.equal(withR2.reverseProxyNoSignUrl, "proxy.example.com");
    assert.equal(withR2.generateFolderObject, true);
    assert.equal(withR2.bypassCorsLocally, false);

    // Simulate user manually overriding fields after applying a preset
    const manuallyOverridden: S3Config = {
      ...withR2,
      s3Endpoint: "https://abc123.r2.cloudflarestorage.com",
      forcePathStyle: false,
    };
    const switchedToCustom = applyS3Preset(manuallyOverridden, "custom");
    assert.equal(
      switchedToCustom.s3Endpoint,
      "https://abc123.r2.cloudflarestorage.com"
    );
    assert.equal(switchedToCustom.s3Region, "auto");
    assert.equal(switchedToCustom.forcePathStyle, false);
    assert.equal(switchedToCustom.preset, "custom");

    // All 5 presets should be handled cleanly
    const allPresets: S3PresetType[] = ["aws", "r2", "b2", "minio", "custom"];
    for (const preset of allPresets) {
      const res = applyS3Preset(original, preset);
      assert.equal(res.preset, preset);
      assert.ok(res.s3Endpoint.length > 0);
      assert.ok(res.s3Region.length > 0);
      assert.equal(typeof res.forcePathStyle, "boolean");
    }
  });
});
