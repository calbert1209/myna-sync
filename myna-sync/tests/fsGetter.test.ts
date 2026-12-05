import { strict as assert } from "assert";
import Module from "module";
import type { MynaSyncPluginSettings } from "../src/baseTypes";

const obsidianStub = {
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
};

function createTestSettings(
  serviceType: MynaSyncPluginSettings["serviceType"] | string
): MynaSyncPluginSettings {
  return {
    s3: {
      s3Endpoint: "s3.us-east-1.amazonaws.com",
      s3Region: "us-east-1",
      s3AccessKeyID: "test-access-key",
      s3SecretAccessKey: "test-secret-key",
      s3BucketName: "test-bucket",
      partsConcurrency: 5,
      forcePathStyle: false,
      remotePrefix: "",
      useAccurateMTime: false,
      reverseProxyNoSignUrl: "",
      generateFolderObject: false,
      bypassCorsLocally: true,
    },
    password: "",
    serviceType: serviceType as MynaSyncPluginSettings["serviceType"],
  };
}

describe("fsGetter tests", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let getClient: typeof import("../src/fsGetter").getClient;
  let FakeFsS3: typeof import("../src/fsS3").FakeFsS3;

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

    ({ getClient } = require("../src/fsGetter"));
    ({ FakeFsS3 } = require("../src/fsS3"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  it("should return a FakeFsS3 instance for serviceType 's3'", () => {
    const settings = createTestSettings("s3");
    const client = getClient(settings, "test-vault", async () => {});

    assert.ok(client instanceof FakeFsS3);
    assert.equal(client.kind, "s3");
  });

  it("should throw an explicit error for unsupported serviceType", () => {
    const settings = createTestSettings("dropbox");
    assert.throws(
      () => getClient(settings, "test-vault", async () => {}),
      /cannot init client for serviceType=dropbox/
    );
  });
});
