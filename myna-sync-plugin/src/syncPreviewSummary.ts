import type { DecisionTypeForMixedEntity } from "./baseTypes";
import type { SyncPlanType } from "./sync";

export const MAX_PREVIEW_ITEMS_PER_CATEGORY = 200;

export interface SyncPreviewItem {
  key: string;
  decision: DecisionTypeForMixedEntity;
}

export interface SyncPreviewSummary {
  uploads: SyncPreviewItem[];
  downloads: SyncPreviewItem[];
  localDeletes: SyncPreviewItem[];
  remoteDeletes: SyncPreviewItem[];
  conflicts: SyncPreviewItem[];
  skipped: SyncPreviewItem[];
  totalPendingCount: number;
}

const UPLOAD_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "local_is_modified_then_push",
  "local_is_created_then_push",
  "folder_existed_local_then_also_create_remote",
]);

const DOWNLOAD_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "remote_is_modified_then_pull",
  "remote_is_created_then_pull",
  "folder_existed_remote_then_also_create_local",
  "folder_to_be_created",
]);

const LOCAL_DELETE_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "remote_is_deleted_thus_also_delete_local",
  "folder_to_be_deleted_on_local",
  "folder_to_be_deleted_on_both",
]);

const REMOTE_DELETE_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "local_is_deleted_thus_also_delete_remote",
  "folder_to_be_deleted_on_remote",
  "folder_to_be_deleted_on_both",
]);

const CONFLICT_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "conflict_created_then_keep_both",
  "conflict_created_then_keep_local",
  "conflict_created_then_keep_remote",
  "conflict_created_then_smart_conflict",
  "conflict_modified_then_keep_both",
  "conflict_modified_then_keep_local",
  "conflict_modified_then_keep_remote",
  "conflict_modified_then_smart_conflict",
]);

const SKIPPED_PREVIEW_DECISIONS = new Set<DecisionTypeForMixedEntity>([
  "local_is_created_too_large_then_do_nothing",
  "remote_is_created_too_large_then_do_nothing",
  "remote_is_incompatible_then_do_nothing",
  "conflict_created_then_do_nothing",
  "folder_to_skip",
]);

/**
 * Groups a computed SyncPlanType into human-readable preview categories,
 * excluding no-op/equal entries and the `/$@meta` sentinel.
 */
export function summarizeSyncPlan(plan: SyncPlanType): SyncPreviewSummary {
  const uploads: SyncPreviewItem[] = [];
  const downloads: SyncPreviewItem[] = [];
  const localDeletes: SyncPreviewItem[] = [];
  const remoteDeletes: SyncPreviewItem[] = [];
  const conflicts: SyncPreviewItem[] = [];
  const skipped: SyncPreviewItem[] = [];
  const pendingKeys = new Set<string>();

  for (const [key, entity] of Object.entries(plan)) {
    if (key === "/$@meta" || entity.decision === undefined) {
      continue;
    }
    const decision = entity.decision;
    const item: SyncPreviewItem = { key, decision };

    if (UPLOAD_PREVIEW_DECISIONS.has(decision)) {
      uploads.push(item);
      pendingKeys.add(key);
    } else if (DOWNLOAD_PREVIEW_DECISIONS.has(decision)) {
      downloads.push(item);
      pendingKeys.add(key);
    } else {
      let matched = false;
      if (LOCAL_DELETE_PREVIEW_DECISIONS.has(decision)) {
        localDeletes.push(item);
        pendingKeys.add(key);
        matched = true;
      }
      if (REMOTE_DELETE_PREVIEW_DECISIONS.has(decision)) {
        remoteDeletes.push(item);
        pendingKeys.add(key);
        matched = true;
      }
      if (!matched) {
        if (CONFLICT_PREVIEW_DECISIONS.has(decision)) {
          conflicts.push(item);
          pendingKeys.add(key);
        } else if (SKIPPED_PREVIEW_DECISIONS.has(decision)) {
          skipped.push(item);
          pendingKeys.add(key);
        }
      }
    }
  }

  const byKey = (a: SyncPreviewItem, b: SyncPreviewItem) =>
    a.key.localeCompare(b.key);
  uploads.sort(byKey);
  downloads.sort(byKey);
  localDeletes.sort(byKey);
  remoteDeletes.sort(byKey);
  conflicts.sort(byKey);
  skipped.sort(byKey);

  return {
    uploads,
    downloads,
    localDeletes,
    remoteDeletes,
    conflicts,
    skipped,
    totalPendingCount: pendingKeys.size,
  };
}
