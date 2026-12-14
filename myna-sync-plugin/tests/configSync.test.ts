import { strict as assert } from "node:assert";
import {
  isConfigPathAllowed,
  isConfigSyncAnyEnabled,
  isHardExcludedConfigRelPath,
} from "../src/configSync";
import { checkIsSkipItemOrNotByName } from "../src/sync";

describe("Selective .obsidian/ Configuration Sync (#25)", () => {
  it("defaults to all categories disabled and rejects all config paths", () => {
    const cfg = {
      appearanceAndThemes: false,
      hotkeysAndCoreSettings: false,
      bookmarks: false,
      communityPlugins: false,
    };
    assert.equal(isConfigSyncAnyEnabled(cfg), false);
    assert.equal(
      isConfigPathAllowed(".obsidian/bookmarks.json", ".obsidian", cfg),
      false
    );
    assert.equal(
      isConfigPathAllowed(".obsidian/appearance.json", ".obsidian", cfg),
      false
    );
    assert.equal(
      checkIsSkipItemOrNotByName(
        ".obsidian/bookmarks.json",
        false,
        ".obsidian",
        [],
        [],
        "glob",
        cfg
      ).finalIsIgnored,
      true
    );
  });

  it("isolates enabled categories and honors custom configDir", () => {
    const cfg = {
      appearanceAndThemes: true,
      hotkeysAndCoreSettings: false,
      bookmarks: true,
      communityPlugins: false,
    };
    assert.equal(
      isConfigPathAllowed(
        ".obsidian-mobile/bookmarks.json",
        ".obsidian-mobile",
        cfg
      ),
      true
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian-mobile/appearance.json",
        ".obsidian-mobile",
        cfg
      ),
      true
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian-mobile/snippets/accent.css",
        ".obsidian-mobile",
        cfg
      ),
      true
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian-mobile/hotkeys.json",
        ".obsidian-mobile",
        cfg
      ),
      false
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian-mobile/community-plugins.json",
        ".obsidian-mobile",
        cfg
      ),
      false
    );

    assert.equal(
      checkIsSkipItemOrNotByName(
        ".obsidian-mobile/bookmarks.json",
        false,
        ".obsidian-mobile",
        [],
        [],
        "glob",
        cfg
      ).finalIsIgnored,
      false
    );
    assert.equal(
      checkIsSkipItemOrNotByName(
        ".obsidian-mobile/hotkeys.json",
        false,
        ".obsidian-mobile",
        [],
        [],
        "glob",
        cfg
      ).finalIsIgnored,
      true
    );
  });

  it("hard-excludes myna-sync/data.json, workspace*.json, .gitignore, logs, and node_modules even when all categories enabled", () => {
    const allEnabled = {
      appearanceAndThemes: true,
      hotkeysAndCoreSettings: true,
      bookmarks: true,
      communityPlugins: true,
    };
    assert.equal(isHardExcludedConfigRelPath("workspace.json"), true);
    assert.equal(isHardExcludedConfigRelPath("workspace-mobile.json"), true);
    assert.equal(
      isHardExcludedConfigRelPath("plugins/myna-sync/data.json"),
      true
    );
    assert.equal(
      isHardExcludedConfigRelPath("plugins/myna-sync/.gitignore"),
      true
    );
    assert.equal(
      isHardExcludedConfigRelPath("plugins/sample-plugin/debug.log"),
      true
    );
    assert.equal(
      isHardExcludedConfigRelPath(
        "plugins/sample-plugin/node_modules/pkg/index.js"
      ),
      true
    );

    assert.equal(
      isConfigPathAllowed(
        ".obsidian/plugins/myna-sync/data.json",
        ".obsidian",
        allEnabled
      ),
      false
    );
    assert.equal(
      isConfigPathAllowed(".obsidian/workspace.json", ".obsidian", allEnabled),
      false
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian/workspace-mobile.json",
        ".obsidian",
        allEnabled
      ),
      false
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian/plugins/sample-plugin/main.js",
        ".obsidian",
        allEnabled
      ),
      true
    );
    assert.equal(
      isConfigPathAllowed(
        ".obsidian/plugins/sample-plugin/data.json",
        ".obsidian",
        allEnabled
      ),
      true
    );
  });
});
