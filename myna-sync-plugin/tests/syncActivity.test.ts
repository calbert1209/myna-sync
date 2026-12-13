import { strict as assert } from "node:assert";
import type { LocalForage } from "../src/localdb";
import {
  MAX_SYNC_ACTIVITY_ENTRIES,
  buildSyncActivityEntry,
  formatDiagnosticSummary,
  getSyncActivityEntriesByVault,
  recordSyncActivityEntry,
  redactSecrets,
} from "../src/syncActivity";

function createInMemoryTable(): LocalForage {
  const map = new Map<string, unknown>();
  return {
    getItem: async <T>(k: string) => (map.get(k) as T | undefined) ?? null,
    setItem: async <T>(k: string, v: T) => {
      map.set(k, v);
      return v;
    },
    keys: async () => Array.from(map.keys()),
    removeItems: async (keys: string[]) => {
      for (const k of keys) map.delete(k);
    },
  } as unknown as LocalForage;
}

describe("SyncActivity & secret redaction", () => {
  it("redacts Authorization Bearer headers, ms1 tokens, and known secrets", () => {
    const raw =
      'Request failed: Authorization: Bearer ms1.secret.abc123 with password "my-e2e-passphrase" and Bearer other_token_xyz';
    const redacted = redactSecrets(raw, ["my-e2e-passphrase"]);

    assert.equal(redacted.includes("ms1.secret.abc123"), false);
    assert.equal(redacted.includes("my-e2e-passphrase"), false);
    assert.equal(redacted.includes("other_token_xyz"), false);
    assert.ok(redacted.includes("Authorization: Bearer [REDACTED]"));
    assert.ok(redacted.includes("[REDACTED]"));
  });

  it("builds a redacted SyncActivityEntry and formats diagnostic summary", () => {
    const entry = buildSyncActivityEntry({
      id: "run-1",
      timestamp: 1_700_000_000_000,
      triggerSource: "manual",
      status: "failed",
      durationMs: 250,
      errorMessage:
        "401 Unauthorized Authorization: Bearer ms1.secret.should_not_leak",
      knownSecrets: ["ms1.secret.should_not_leak", "super-secret-pw"],
    });

    assert.equal(entry.status, "failed");
    assert.equal(
      entry.errorMessage?.includes("ms1.secret.should_not_leak"),
      false
    );

    const summary = formatDiagnosticSummary(entry, [
      "ms1.secret.should_not_leak",
      "super-secret-pw",
    ]);
    assert.equal(summary.includes("ms1.secret.should_not_leak"), false);
    assert.equal(summary.includes("super-secret-pw"), false);
    assert.ok(summary.includes("Status: failed"));
  });

  it("prunes entries beyond MAX_SYNC_ACTIVITY_ENTRIES (50) per vault", async () => {
    const db = { syncActivityTbl: createInMemoryTable() };
    for (let i = 0; i < MAX_SYNC_ACTIVITY_ENTRIES + 5; i++) {
      await recordSyncActivityEntry(db, "vault-1", {
        id: `id-${i}`,
        timestamp: 1000 + i,
        triggerSource: "manual",
        status: "success",
        durationMs: 10,
        counts: {
          uploaded: 0,
          downloaded: 0,
          localDeleted: 0,
          remoteDeleted: 0,
          conflicts: 0,
          skipped: 0,
        },
        files: [],
        totalFilesCount: 0,
      });
    }

    const entries = await getSyncActivityEntriesByVault(db, "vault-1");
    assert.equal(entries.length, MAX_SYNC_ACTIVITY_ENTRIES);
    // Reverse-chronological: newest first (1054 down to 1005)
    assert.equal(entries[0]?.timestamp, 1000 + MAX_SYNC_ACTIVITY_ENTRIES + 4);
    assert.equal(entries[entries.length - 1]?.timestamp, 1005);
  });
});
