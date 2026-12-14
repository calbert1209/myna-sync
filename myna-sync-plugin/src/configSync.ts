import type { ConfigSyncSettings } from "./baseTypes";

const HOTKEY_AND_CORE_FILES = new Set([
  "app.json",
  "core-plugins.json",
  "hotkeys.json",
  "graph.json",
  "types.json",
]);

/**
 * Returns true if at least one selective config sync category is enabled.
 */
export function isConfigSyncAnyEnabled(
  configSync?: ConfigSyncSettings
): boolean {
  if (!configSync) return false;
  return Boolean(
    configSync.appearanceAndThemes ||
      configSync.hotkeysAndCoreSettings ||
      configSync.bookmarks ||
      configSync.communityPlugins
  );
}

/**
 * Returns true if `key` is the vault's configDir or inside it.
 */
export function isInsideConfigDir(key: string, configDir: string): boolean {
  if (!configDir.startsWith(".")) {
    throw Error(`configDir should starts with . but we get ${configDir}`);
  }
  const cleanDir = configDir.replace(/\/+$/, "");
  return (
    key === cleanDir || key === `${cleanDir}/` || key.startsWith(`${cleanDir}/`)
  );
}

/**
 * Returns true for volatile/device-specific config paths that must NEVER sync
 * even when all config sync categories are enabled.
 */
export function isHardExcludedConfigRelPath(
  relPath: string,
  pluginID = "myna-sync"
): boolean {
  const clean = relPath.replace(/^\/+|\/+$/g, "");
  if (clean === "") return false;

  if (clean === "workspace.json" || clean === "workspace-mobile.json") {
    return true;
  }

  if (
    clean === `plugins/${pluginID}/data.json` ||
    clean === `plugins/${pluginID}/.gitignore`
  ) {
    return true;
  }

  const base = clean.split("/").pop() ?? clean;
  if (
    base === ".gitignore" ||
    base === ".DS_Store" ||
    base === "Thumbs.db" ||
    base.endsWith(".log") ||
    base.endsWith(".tmp") ||
    base.endsWith(".bak")
  ) {
    return true;
  }

  const segments = clean.split("/");
  if (segments.includes("node_modules")) {
    return true;
  }

  return false;
}

/**
 * Returns true if `key` is inside `configDir` and explicitly allowed by `configSync`
 * while not matching any hard-exclusion rule.
 */
export function isConfigPathAllowed(
  key: string,
  configDir: string,
  configSync?: ConfigSyncSettings,
  pluginID = "myna-sync"
): boolean {
  if (!isConfigSyncAnyEnabled(configSync)) {
    return false;
  }
  if (!isInsideConfigDir(key, configDir)) {
    return false;
  }

  const cleanDir = configDir.replace(/\/+$/, "");
  if (key === cleanDir || key === `${cleanDir}/`) {
    return true;
  }

  const rel = key.slice(cleanDir.length + 1).replace(/\/+$/, "");
  if (isHardExcludedConfigRelPath(rel, pluginID)) {
    return false;
  }

  if (configSync?.appearanceAndThemes) {
    if (
      rel === "appearance.json" ||
      rel === "themes" ||
      rel.startsWith("themes/") ||
      rel === "snippets" ||
      rel.startsWith("snippets/")
    ) {
      return true;
    }
  }

  if (configSync?.hotkeysAndCoreSettings) {
    if (HOTKEY_AND_CORE_FILES.has(rel)) {
      return true;
    }
  }

  if (configSync?.bookmarks) {
    if (rel === "bookmarks.json") {
      return true;
    }
  }

  if (configSync?.communityPlugins) {
    if (
      rel === "community-plugins.json" ||
      rel === "plugins" ||
      rel.startsWith("plugins/")
    ) {
      return true;
    }
  }

  return false;
}
