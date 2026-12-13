import type { SyncTriggerSourceType } from "./baseTypes";
import type { InternalDBs } from "./localdb";
import type { SyncPlanType } from "./sync";
import { summarizeSyncPlan } from "./syncPreviewSummary";

export const MAX_SYNC_ACTIVITY_ENTRIES = 50;
export const MAX_SYNC_ACTIVITY_FILES = 100;

export type SyncActivityStatus = "success" | "failed" | "aborted";

export type SyncActivityFileActionType =
  | "upload"
  | "download"
  | "delete_local"
  | "delete_remote"
  | "conflict"
  | "skip";

export interface SyncActivityFileAction {
  path: string;
  action: SyncActivityFileActionType;
}

export interface SyncActivityCounts {
  uploaded: number;
  downloaded: number;
  localDeleted: number;
  remoteDeleted: number;
  conflicts: number;
  skipped: number;
}

export interface SyncActivityEntry {
  id: string;
  timestamp: number;
  triggerSource: SyncTriggerSourceType;
  status: SyncActivityStatus;
  durationMs: number;
  counts: SyncActivityCounts;
  files: SyncActivityFileAction[];
  totalFilesCount: number;
  errorMessage?: string;
}

/**
 * Redacts Bearer tokens, Authorization headers, `ms1...` tokens, and any
 * known runtime secrets (tokens/passwords) from diagnostic strings.
 */
export function redactSecrets(
  input: string,
  knownSecrets: readonly string[] = []
): string {
  let out = input;

  // Replace known secrets first (longest first to avoid partial match leaks)
  const uniqueSecrets = Array.from(
    new Set(knownSecrets.map((s) => s.trim()).filter((s) => s.length >= 3))
  ).sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    out = out.split(secret).join("[REDACTED]");
  }

  // Redact Authorization: Bearer <token>
  out = out.replace(
    /Authorization\s*:\s*Bearer\s+[^\s"']+/gi,
    "Authorization: Bearer [REDACTED]"
  );

  // Redact standalone Bearer <token>
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");

  // Redact Myna token pattern (ms1...)
  out = out.replace(/\bms1[A-Za-z0-9._-]{4,}/g, "[REDACTED_TOKEN]");

  return out;
}

/**
 * Formats a concise human-readable count summary for an activity entry.
 */
export function formatActivityCountsSummary(
  counts: SyncActivityCounts
): string {
  const parts: string[] = [];
  if (counts.uploaded > 0) parts.push(`+${counts.uploaded} uploaded`);
  if (counts.downloaded > 0) parts.push(`↓${counts.downloaded} downloaded`);
  if (counts.localDeleted > 0) {
    parts.push(`-${counts.localDeleted} local deleted`);
  }
  if (counts.remoteDeleted > 0) {
    parts.push(`-${counts.remoteDeleted} remote deleted`);
  }
  if (counts.conflicts > 0) {
    parts.push(
      `${counts.conflicts} ${counts.conflicts === 1 ? "conflict" : "conflicts"}`
    );
  }
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  if (parts.length === 0) return "No file changes";
  return parts.join(", ");
}

/**
 * Formats a full redacted diagnostic summary suitable for clipboard copy.
 */
export function formatDiagnosticSummary(
  entry: SyncActivityEntry,
  knownSecrets: readonly string[] = []
): string {
  const lines = [
    `Myna-Sync Diagnostic Summary`,
    `Timestamp: ${new Date(entry.timestamp).toISOString()}`,
    `Status: ${entry.status}`,
    `Trigger: ${entry.triggerSource}`,
    `Duration: ${entry.durationMs}ms`,
    `Summary: ${formatActivityCountsSummary(entry.counts)}`,
  ];

  if (entry.errorMessage) {
    lines.push(`Error: ${entry.errorMessage}`);
  }

  if (entry.files.length > 0) {
    lines.push(`Files (${entry.files.length}/${entry.totalFilesCount}):`);
    for (const f of entry.files) {
      lines.push(`  [${f.action}] ${f.path}`);
    }
  }

  return redactSecrets(lines.join("\n"), knownSecrets);
}

/**
 * Builds a compact SyncActivityEntry from a completed sync run.
 */
export function buildSyncActivityEntry(params: {
  id: string;
  timestamp: number;
  triggerSource: SyncTriggerSourceType;
  status: SyncActivityStatus;
  durationMs: number;
  syncPlan?: SyncPlanType;
  conflictCopyCount?: number;
  errorMessage?: string;
  knownSecrets?: readonly string[];
}): SyncActivityEntry {
  const allFiles: SyncActivityFileAction[] = [];
  const counts: SyncActivityCounts = {
    uploaded: 0,
    downloaded: 0,
    localDeleted: 0,
    remoteDeleted: 0,
    conflicts: params.conflictCopyCount ?? 0,
    skipped: 0,
  };

  if (params.syncPlan !== undefined) {
    const summary = summarizeSyncPlan(params.syncPlan);
    counts.uploaded = summary.uploads.length;
    counts.downloaded = summary.downloads.length;
    counts.localDeleted = summary.localDeletes.length;
    counts.remoteDeleted = summary.remoteDeletes.length;
    counts.conflicts = Math.max(counts.conflicts, summary.conflicts.length);
    counts.skipped = summary.skipped.length;

    for (const item of summary.uploads) {
      allFiles.push({ path: item.key, action: "upload" });
    }
    for (const item of summary.downloads) {
      allFiles.push({ path: item.key, action: "download" });
    }
    for (const item of summary.localDeletes) {
      allFiles.push({ path: item.key, action: "delete_local" });
    }
    for (const item of summary.remoteDeletes) {
      allFiles.push({ path: item.key, action: "delete_remote" });
    }
    for (const item of summary.conflicts) {
      allFiles.push({ path: item.key, action: "conflict" });
    }
    for (const item of summary.skipped) {
      allFiles.push({ path: item.key, action: "skip" });
    }
  }

  const redactedError =
    params.errorMessage !== undefined && params.errorMessage.trim() !== ""
      ? redactSecrets(params.errorMessage, params.knownSecrets)
      : undefined;

  return {
    id: params.id,
    timestamp: params.timestamp,
    triggerSource: params.triggerSource,
    status: params.status,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    counts,
    files: allFiles.slice(0, MAX_SYNC_ACTIVITY_FILES),
    totalFilesCount: allFiles.length,
    errorMessage: redactedError,
  };
}

/**
 * Persists a SyncActivityEntry in `db.syncActivityTbl` and prunes older
 * entries for the vault beyond `MAX_SYNC_ACTIVITY_ENTRIES`.
 */
export async function recordSyncActivityEntry(
  db: Pick<InternalDBs, "syncActivityTbl">,
  vaultRandomID: string,
  entry: SyncActivityEntry
): Promise<void> {
  const tbl = db.syncActivityTbl;
  if (!tbl) {
    return;
  }

  const key = `${vaultRandomID}\t${entry.timestamp}\t${entry.id}`;
  await tbl.setItem(key, entry);

  // Prune entries for this vault beyond MAX_SYNC_ACTIVITY_ENTRIES
  const allKeys = await tbl.keys();
  const prefix = `${vaultRandomID}\t`;
  const vaultKeys = allKeys.filter((k) => k.startsWith(prefix));
  if (vaultKeys.length <= MAX_SYNC_ACTIVITY_ENTRIES) {
    return;
  }

  const entriesWithKeys: Array<{ key: string; ts: number }> = [];
  for (const k of vaultKeys) {
    const val = await tbl.getItem<SyncActivityEntry>(k);
    const ts =
      val?.timestamp ??
      Number.parseInt(k.slice(prefix.length).split("\t")[0] ?? "0", 10);
    entriesWithKeys.push({ key: k, ts: Number.isNaN(ts) ? 0 : ts });
  }

  entriesWithKeys.sort((a, b) => b.ts - a.ts);
  const toRemove = entriesWithKeys
    .slice(MAX_SYNC_ACTIVITY_ENTRIES)
    .map((x) => x.key);
  if (toRemove.length > 0) {
    await tbl.removeItems(toRemove);
  }
}

/**
 * Returns all persisted SyncActivityEntry records for a vault, sorted
 * reverse-chronologically (newest first).
 */
export async function getSyncActivityEntriesByVault(
  db: Pick<InternalDBs, "syncActivityTbl">,
  vaultRandomID: string
): Promise<SyncActivityEntry[]> {
  const tbl = db.syncActivityTbl;
  if (!tbl) {
    return [];
  }

  const prefix = `${vaultRandomID}\t`;
  const allKeys = (await tbl.keys()).filter((k) => k.startsWith(prefix));
  const entries: SyncActivityEntry[] = [];
  for (const k of allKeys) {
    const val = await tbl.getItem<SyncActivityEntry>(k);
    if (val) {
      entries.push(val);
    }
  }
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return entries;
}
