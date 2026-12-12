export interface PlatformFlags {
  isWin?: boolean;
  isMacOS?: boolean;
  isIosApp?: boolean;
}

const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*\\]/;
const WINDOWS_CONTROL_CHARS_RE = /[\x00-\x1f]/;
const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function resolvePlatform(platform?: PlatformFlags): Required<PlatformFlags> {
  if (platform) {
    return {
      isWin: Boolean(platform.isWin),
      isMacOS: Boolean(platform.isMacOS),
      isIosApp: Boolean(platform.isIosApp),
    };
  }
  try {
    // Lazy-load obsidian so Node unit tests importing sync.ts don't require an obsidian stub.
    const { Platform } = require("obsidian") as { Platform?: PlatformFlags };
    return {
      isWin: Boolean(Platform?.isWin),
      isMacOS: Boolean(Platform?.isMacOS),
      isIosApp: Boolean(Platform?.isIosApp),
    };
  } catch {
    return { isWin: false, isMacOS: false, isIosApp: false };
  }
}

/**
 * Validates a vault-relative path against the current (or supplied) OS filename rules.
 * Returns a human-readable incompatibility reason, or `null` if valid.
 */
export function validateRemotePathForPlatform(
  path: string,
  platform?: PlatformFlags
): string | null {
  const { isWin } = resolvePlatform(platform);
  if (!isWin) {
    return null;
  }

  const segments = path.split("/").filter((seg) => seg.length > 0);
  for (const segment of segments) {
    const forbiddenMatch = segment.match(WINDOWS_FORBIDDEN_CHARS_RE);
    if (forbiddenMatch) {
      return `contains Windows-forbidden character "${forbiddenMatch[0]}"`;
    }
    if (WINDOWS_CONTROL_CHARS_RE.test(segment)) {
      return "contains Windows-forbidden control character";
    }
    if (segment.endsWith(" ") || segment.endsWith(".")) {
      return "has a trailing space or dot not allowed on Windows";
    }
    const baseName = segment.split(".")[0]?.toUpperCase() ?? "";
    if (WINDOWS_RESERVED_NAMES.has(baseName)) {
      return `uses Windows-reserved device name "${baseName}"`;
    }
  }

  return null;
}

/**
 * Detects case-insensitive path collisions among remote paths on case-insensitive platforms
 * (Windows, macOS, iOS). Returns a map from each colliding path to a human-readable reason.
 */
export function findCaseCollisions(
  paths: string[],
  platform?: PlatformFlags
): Map<string, string> {
  const { isWin, isMacOS, isIosApp } = resolvePlatform(platform);
  const collisions = new Map<string, string>();
  if (!(isWin || isMacOS || isIosApp)) {
    return collisions;
  }

  const byLower = new Map<string, Set<string>>();
  for (const path of paths) {
    const lower = path.toLowerCase();
    let group = byLower.get(lower);
    if (!group) {
      group = new Set<string>();
      byLower.set(lower, group);
    }
    group.add(path);
  }

  for (const group of byLower.values()) {
    if (group.size > 1) {
      const all = Array.from(group);
      for (const path of all) {
        const others = all.filter((p) => p !== path);
        collisions.set(
          path,
          `case-insensitive collision with ${others.map((o) => `"${o}"`).join(", ")}`
        );
      }
    }
  }

  return collisions;
}
