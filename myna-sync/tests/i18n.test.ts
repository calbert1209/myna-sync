import { strict as assert } from "assert";
import fs from "fs";
import path from "path";

import { LANGS } from "../src/langs";

const LOCALE_NAMES = ["en", "zh_cn", "zh_tw"] as const;

const S3_PRESET_KEYS = [
  "settings_s3_preset_name",
  "settings_s3_preset_desc",
  "settings_s3_preset_aws",
  "settings_s3_preset_r2",
  "settings_s3_preset_b2",
  "settings_s3_preset_minio",
  "settings_s3_preset_custom",
] as const;

const REQUIRED_CORE_KEYS = [
  "confirm",
  "syncrun_step1",
  "syncrun_passworderr",
  "command_startsync",
  "statusbar_syncing",
  "modal_password_title",
  "settings_password",
  "settings_password_desc",
  "settings_s3",
  "settings_s3_endpoint",
  "settings_s3_region",
  "settings_s3_accesskeyid",
  "settings_s3_secretaccesskey",
  "settings_s3_bucketname",
  "settings_remoteprefix_s3",
] as const;

const FORBIDDEN_STRIPPED_KEYS = [
  "settings_dropbox",
  "settings_webdav",
  "settings_onedrive",
  "settings_webdis",
  "settings_chooseservice",
  "settings_encryptionmethod_rclone",
  "settings_importexport",
  "modal_qr_shortdesc",
  "protocol_saveqr",
  "protocol_dropbox_connecting",
  "protocol_onedrive_connecting",
  "statusbar_sync_source_auto_sync_on_save",
  "modal_syncconfig_attn",
  "modal_syncconfig_secondconfirm",
  "modal_syncconfig_notice",
  "settings_synconsave",
  "settings_s3_reverse_proxy_no_sign_url",
  "settings_s3_generatefolderobject",
  "settings_configdir",
  "settings_bookmarks",
  "settings_obfuscatesettingfile",
  "syncalgov3_title",
  "syncalgov3_texts",
  "syncalgov3_checkbox_manual_backup",
  "syncalgov3_checkbox_requiremultidevupdate",
  "syncalgov3_button_agree",
  "syncalgov3_button_disagree",
] as const;

function loadLocaleJson(
  name: (typeof LOCALE_NAMES)[number]
): Record<string, string> {
  const filePath = path.resolve(
    __dirname,
    "..",
    "src",
    "langs",
    `${name}.json`
  );
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as Record<string, string>;
}

describe("i18n locale files", () => {
  it("should parse en, zh_cn, and zh_tw as valid JSON objects", () => {
    for (const name of LOCALE_NAMES) {
      const parsed = loadLocaleJson(name);
      assert.equal(typeof parsed, "object");
      assert.ok(parsed !== null);
      assert.ok(Object.keys(parsed).length > 0);
      assert.deepEqual(LANGS[name], parsed);
    }
  });

  it("should have zero empty values across all locales", () => {
    for (const name of LOCALE_NAMES) {
      const parsed = loadLocaleJson(name);
      for (const [key, value] of Object.entries(parsed)) {
        assert.equal(
          typeof value,
          "string",
          `${name}.json key "${key}" must be a string`
        );
        assert.ok(
          value.trim().length > 0,
          `${name}.json key "${key}" must not be empty`
        );
      }
    }
  });

  it("should have identical key parity across en, zh_cn, and zh_tw", () => {
    const enKeys = Object.keys(loadLocaleJson("en")).sort();
    const zhCnKeys = Object.keys(loadLocaleJson("zh_cn")).sort();
    const zhTwKeys = Object.keys(loadLocaleJson("zh_tw")).sort();

    assert.deepEqual(zhCnKeys, enKeys);
    assert.deepEqual(zhTwKeys, enKeys);
  });

  it("should include all S3 preset keys across all locales", () => {
    for (const name of LOCALE_NAMES) {
      const parsed = loadLocaleJson(name);
      for (const key of S3_PRESET_KEYS) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(parsed, key),
          `${name}.json missing preset key "${key}"`
        );
      }
    }
  });

  it("should keep S3, OpenSSL, and core sync keys and strip non-S3 / RClone / QR keys", () => {
    const en = loadLocaleJson("en");
    for (const key of REQUIRED_CORE_KEYS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(en, key),
        `en.json missing required core key "${key}"`
      );
    }
    for (const key of FORBIDDEN_STRIPPED_KEYS) {
      assert.ok(
        !Object.prototype.hasOwnProperty.call(en, key),
        `en.json should not contain stripped key "${key}"`
      );
    }
  });
});
