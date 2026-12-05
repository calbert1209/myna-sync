import { strict as assert } from "assert";

import type { MynaSyncPluginSettings } from "../src/baseTypes";
import { messyConfigToNormal, normalConfigToMessy } from "../src/configPersist";

const DEFAULT_SETTINGS: MynaSyncPluginSettings = {
  s3: {
    s3Endpoint: "https://s3.us-east-1.amazonaws.com",
    s3Region: "us-east-1",
    s3AccessKeyID: "acc",
    s3SecretAccessKey: "sec-测试中文-🍎",
    s3BucketName: "my-vault-bucket",
    forcePathStyle: false,
    remotePrefix: "vault/",
    preset: "aws",
  },
  password: "password",
  serviceType: "s3",
  encryptionMethod: "openssl-base64",
  currLogLevel: "info",
  ignorePaths: ["somefoldertoignore"],
  enableStatusBarInfo: true,
};

describe("Config Persist tests", () => {
  it("should encrypt and decrypt S3 and openssl-base64 settings back and forth correctly", async () => {
    const k = DEFAULT_SETTINGS;
    const k2 = normalConfigToMessy(k);
    assert.ok(k2 !== null && k2 !== undefined);
    assert.ok("readme" in k2 && "d" in k2);
    assert.equal(k2.d.includes("sec-"), false);

    const k3 = messyConfigToNormal(k2);
    assert.deepEqual(k3, k);
    assert.equal(k3?.serviceType, "s3");
    assert.equal(k3?.encryptionMethod, "openssl-base64");
  });

  it("should pass through null, undefined, and plain settings unchanged", async () => {
    assert.equal(normalConfigToMessy(null), null);
    assert.equal(normalConfigToMessy(undefined), undefined);
    assert.equal(messyConfigToNormal(null), null);
    assert.equal(messyConfigToNormal(undefined), undefined);
    assert.deepEqual(messyConfigToNormal(DEFAULT_SETTINGS), DEFAULT_SETTINGS);
  });
});
