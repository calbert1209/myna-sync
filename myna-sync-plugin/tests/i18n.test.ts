import { strict as assert } from "assert";
import fs from "fs";
import path from "path";

import { LANGS } from "../src/langs";

const LOCALE_NAMES = ["en", "zh_cn", "zh_tw"] as const;

const REQUIRED_REMOTE_KEYS = [
  "settings_remote",
  "settings_remote_desc",
  "settings_remote_endpoint",
  "settings_remote_endpoint_desc",
  "settings_remote_token",
  "settings_remote_token_desc",
  "settings_remote_vault",
  "settings_remote_vault_desc",
  "settings_remote_vault_refresh",
  "settings_remote_vault_create",
  "modal_createvault_title",
  "modal_createvault_placeholder",
  "modal_createvault_submit",
  "settings_remote_connect_succ",
  "settings_remote_connect_fail",
] as const;

const REQUIRED_CORE_KEYS = [
  "confirm",
  "syncrun_step1",
  "syncrun_passworderr",
  "command_startsync",
  "statusbar_syncing",
  "settings_password",
  "settings_password_desc",
  "settings_resetcache_desc",
] as const;

const FORBIDDEN_LEGACY_S3_KEYS = [
  "settings_s3",
  "settings_s3_cors",
  "settings_s3_prod",
  "settings_s3_prod1",
  "settings_s3_prod2",
  "settings_s3_prod3",
  "settings_s3_preset_name",
  "settings_s3_preset_desc",
  "settings_s3_preset_aws",
  "settings_s3_preset_r2",
  "settings_s3_preset_b2",
  "settings_s3_preset_minio",
  "settings_s3_preset_custom",
  "settings_s3_endpoint",
  "settings_s3_region",
  "settings_s3_region_desc",
  "settings_s3_accesskeyid",
  "settings_s3_accesskeyid_desc",
  "settings_s3_secretaccesskey",
  "settings_s3_secretaccesskey_desc",
  "settings_s3_bucketname",
  "settings_s3_bypasscorslocally",
  "settings_s3_bypasscorslocally_desc",
  "settings_s3_parts",
  "settings_s3_parts_desc",
  "settings_s3_accuratemtime",
  "settings_s3_accuratemtime_desc",
  "settings_s3_urlstyle",
  "settings_s3_urlstyle_desc",
  "settings_s3_connect_succ",
  "settings_s3_connect_fail",
  "settings_remoteprefix_s3",
  "settings_remoteprefix_s3_desc",
  "modal_remoteprefix_s3_title",
  "modal_remoteprefix_s3_shortdesc",
  "modal_remoteprefix_s3_invaliddirhint",
  "modal_remoteprefix_s3_tosave",
  "modal_remoteprefix_s3_secondconfirm_empty",
  "modal_remoteprefix_s3_secondconfirm_change",
  "modal_remoteprefix_s3_notice",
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
  "modal_password_title",
  "modal_password_attn2",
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

  it("should include all required Myna Sync remote connection keys across all locales", () => {
    for (const name of LOCALE_NAMES) {
      const parsed = loadLocaleJson(name);
      for (const key of REQUIRED_REMOTE_KEYS) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(parsed, key),
          `${name}.json missing remote key "${key}"`
        );
      }
    }
  });

  it("should keep OpenSSL and core sync keys and strip legacy S3 / RClone / QR keys across all locales", () => {
    for (const name of LOCALE_NAMES) {
      const parsed = loadLocaleJson(name);
      for (const key of REQUIRED_CORE_KEYS) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(parsed, key),
          `${name}.json missing required core key "${key}"`
        );
      }
      for (const key of FORBIDDEN_LEGACY_S3_KEYS) {
        assert.ok(
          !Object.prototype.hasOwnProperty.call(parsed, key),
          `${name}.json should not contain legacy S3 key "${key}"`
        );
      }
      for (const key of FORBIDDEN_STRIPPED_KEYS) {
        assert.ok(
          !Object.prototype.hasOwnProperty.call(parsed, key),
          `${name}.json should not contain stripped key "${key}"`
        );
      }
      assert.ok(
        !/\bs3\b/i.test(parsed.settings_resetcache_desc),
        `${name}.json settings_resetcache_desc should not mention S3`
      );
      assert.ok(
        !parsed.syncrun_step1.includes("{{serviceType}}") &&
          !parsed.syncrun_shortstep1.includes("{{serviceType}}"),
        `${name}.json syncrun_step1/shortstep1 should not leak {{serviceType}}`
      );
      assert.ok(
        !parsed.syncrun_shortstep1.includes("1/2") &&
          !parsed.syncrun_shortstep2.includes("2/2"),
        `${name}.json info-level shortstep toasts should not contain 1/2 or 2/2`
      );
    }
  });
});
