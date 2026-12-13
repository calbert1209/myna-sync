import type { SyncTriggerSourceType } from "./baseTypes";

export interface NetworkConnectionLike {
  type?: string;
  effectiveType?: string;
  saveData?: boolean;
}

export interface MeteredCheckResult {
  metered: boolean;
  reason?: string;
}

export interface SyncSkipDecision {
  skip: boolean;
  reason?: "paused" | "metered";
  detail?: string;
}

/**
 * Checks whether the current runtime reports a metered/cellular connection.
 * Guards safely when `navigator.connection` is undefined (e.g. Safari / iOS WKWebView)
 * so it never throws or falsely blocks sync.
 */
export function isMeteredConnection(
  conn?: NetworkConnectionLike | null
): MeteredCheckResult {
  if (conn === undefined || conn === null) {
    return { metered: false };
  }
  if (conn.saveData === true) {
    return { metered: true, reason: "Data Saver is enabled" };
  }
  if (conn.type === "cellular") {
    return { metered: true, reason: "Cellular connection detected" };
  }
  return { metered: false };
}

/**
 * Returns true if the current browser/WebView exposes `navigator.connection`.
 */
export function isNetworkInformationSupported(
  nav: { connection?: unknown } | undefined = typeof navigator !== "undefined"
    ? (navigator as unknown as { connection?: unknown })
    : undefined
): boolean {
  return Boolean(nav && "connection" in nav && nav.connection !== undefined);
}

/**
 * Determines whether an incoming sync trigger should be skipped due to
 * `syncPaused` or `pauseOnMeteredNetwork`. Explicit `"manual"` and `"dry"`
 * triggers are never skipped.
 */
export function shouldSkipSyncForPauseOrMetered(
  triggerSource: SyncTriggerSourceType,
  syncPaused: boolean,
  pauseOnMeteredNetwork: boolean,
  conn?: NetworkConnectionLike | null
): SyncSkipDecision {
  const isAuto = triggerSource === "auto" || triggerSource === "auto_once_init";
  if (!isAuto) {
    return { skip: false };
  }

  if (syncPaused) {
    return { skip: true, reason: "paused" };
  }

  if (pauseOnMeteredNetwork) {
    const meteredRes = isMeteredConnection(conn);
    if (meteredRes.metered) {
      return {
        skip: true,
        reason: "metered",
        detail: meteredRes.reason,
      };
    }
  }

  return { skip: false };
}
