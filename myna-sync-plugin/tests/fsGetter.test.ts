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
    remote: {
      endpointUrl: "https://sync.example.com",
      authToken: "test-token",
      authTokenSecretId: "test-remote-token",
      vaultId: "default",
    },
    password: "",
    serviceType: serviceType as MynaSyncPluginSettings["serviceType"],
  };
}

describe("fsGetter tests", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let getClient: typeof import("../src/fsGetter").getClient;
  let FakeFsRemote: typeof import("../src/fsRemote").FakeFsRemote;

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
    ({ FakeFsRemote } = require("../src/fsRemote"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  it("should return a FakeFsRemote instance for serviceType 'myna'", () => {
    const settings = createTestSettings("myna");
    const client = getClient(settings, "test-vault", async () => {});

    assert.ok(client instanceof FakeFsRemote);
    assert.equal(client.kind, "myna");
  });

  it("should throw an explicit error for unsupported serviceType", () => {
    const settings = createTestSettings("dropbox");
    assert.throws(
      () => getClient(settings, "test-vault", async () => {}),
      /cannot init client for serviceType=dropbox/
    );
  });
});
