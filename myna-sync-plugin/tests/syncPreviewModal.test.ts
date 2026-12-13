import { strict as assert } from "node:assert";
import type { MixedEntity } from "../src/baseTypes";
import type { SyncPlanType } from "../src/sync";
import {
  MAX_PREVIEW_ITEMS_PER_CATEGORY,
  summarizeSyncPlan,
} from "../src/syncPreviewSummary";

function makeEntity(
  key: string,
  decision: MixedEntity["decision"]
): MixedEntity {
  return { key, decision };
}

describe("summarizeSyncPlan", () => {
  it("returns empty summary when plan only has equal/only_history/$@meta entries", () => {
    const plan: SyncPlanType = {
      "/$@meta": { key: "/$@meta" },
      "note-a.md": makeEntity("note-a.md", "equal"),
      "note-b.md": makeEntity("note-b.md", "only_history"),
      "folder/": makeEntity("folder/", "folder_existed_both_then_do_nothing"),
    };

    const summary = summarizeSyncPlan(plan);
    assert.equal(summary.totalPendingCount, 0);
    assert.equal(summary.uploads.length, 0);
    assert.equal(summary.downloads.length, 0);
    assert.equal(summary.localDeletes.length, 0);
    assert.equal(summary.remoteDeletes.length, 0);
    assert.equal(summary.conflicts.length, 0);
    assert.equal(summary.skipped.length, 0);
  });

  it("groups uploads, downloads, deletions, conflicts, and skipped accurately", () => {
    const plan: SyncPlanType = {
      "up-new.md": makeEntity("up-new.md", "local_is_created_then_push"),
      "up-mod.md": makeEntity("up-mod.md", "local_is_modified_then_push"),
      "down-new.md": makeEntity("down-new.md", "remote_is_created_then_pull"),
      "del-local.md": makeEntity(
        "del-local.md",
        "remote_is_deleted_thus_also_delete_local"
      ),
      "del-remote.md": makeEntity(
        "del-remote.md",
        "local_is_deleted_thus_also_delete_remote"
      ),
      "conflict.md": makeEntity(
        "conflict.md",
        "conflict_modified_then_keep_both"
      ),
      "too-big.md": makeEntity(
        "too-big.md",
        "local_is_created_too_large_then_do_nothing"
      ),
      "bad-path.md": makeEntity(
        "bad-path.md",
        "remote_is_incompatible_then_do_nothing"
      ),
      "same.md": makeEntity("same.md", "equal"),
    };

    const summary = summarizeSyncPlan(plan);
    assert.equal(summary.totalPendingCount, 8);
    assert.deepEqual(
      summary.uploads.map((x) => x.key),
      ["up-mod.md", "up-new.md"]
    );
    assert.deepEqual(
      summary.downloads.map((x) => x.key),
      ["down-new.md"]
    );
    assert.deepEqual(
      summary.localDeletes.map((x) => x.key),
      ["del-local.md"]
    );
    assert.deepEqual(
      summary.remoteDeletes.map((x) => x.key),
      ["del-remote.md"]
    );
    assert.deepEqual(
      summary.conflicts.map((x) => x.key),
      ["conflict.md"]
    );
    assert.deepEqual(
      summary.skipped.map((x) => x.key),
      ["bad-path.md", "too-big.md"]
    );
  });

  it("defines MAX_PREVIEW_ITEMS_PER_CATEGORY as 200", () => {
    assert.equal(MAX_PREVIEW_ITEMS_PER_CATEGORY, 200);
  });
});
