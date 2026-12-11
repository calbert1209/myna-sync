import crypto from "node:crypto";
import { expect } from "@wdio/globals";
import {
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  listFileExplorerPaths,
  listVaultMarkdownFilesOnDisk,
  openConflictActionDropdownInSettings,
  readVaultFile,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

const CONFLICT_SUFFIX_SOURCE = String.raw`\(conflict \d{4}-\d{2}-\d{2}-\d{6}\)`;
const CONFLICT_SUFFIX_GLOBAL_RE = new RegExp(CONFLICT_SUFFIX_SOURCE, "g");
const conflictCopyRegex = (baseName: string): RegExp =>
  new RegExp(`^${baseName} ${CONFLICT_SUFFIX_SOURCE}\\.md$`);

const CONFLICT_COPY_RE = conflictCopyRegex("Note");
const DAILY_CONFLICT_RE = conflictCopyRegex("2026-12-11");

function uniqueVaultId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

describe("Issue #26: Non-Destructive Conflict Resolution (Keep Both)", () => {
  const tempVaults: string[] = [];

  function trackVault(vaultPath: string): string {
    tempVaults.push(vaultPath);
    return vaultPath;
  }

  afterEach(() => {
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1: Fresh install defaults to keep_both and upgrade retains keep_newer", async () => {
    const freshVault = trackVault(createTempVault("case1-fresh"));
    await switchToVault(freshVault);

    const freshDropdown = await openConflictActionDropdownInSettings();
    expect(freshDropdown.value).toBe("keep_both");
    expect(freshDropdown.options.map((o) => o.value)).toEqual([
      "keep_both",
      "keep_newer",
      "keep_larger",
    ]);

    const upgradeVault = trackVault(
      createTempVault("case1-upgrade", {
        conflictAction: "keep_newer",
      })
    );
    await switchToVault(upgradeVault);

    const upgradeDropdown = await openConflictActionDropdownInSettings();
    expect(upgradeDropdown.value).toBe("keep_newer");
  });

  async function runModifiedConflictScenario(options?: {
    password?: string;
  }): Promise<{ vaultA: string; vaultB: string; conflictCopyName: string }> {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId(
      options?.password ? "conflict-mod-enc" : "conflict-mod"
    );
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("case2-a"));
    const vaultB = trackVault(createTempVault("case2-b"));

    // 1. Vault A creates Note.md = "Baseline" and syncs
    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: options?.password,
    });
    await writeVaultFile(vaultA, "Note.md", "Baseline");
    await triggerSyncAndWait();

    // 2. Vault B syncs and receives Baseline
    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, {
      endpointUrl,
      token,
      vaultId,
      password: options?.password,
    });
    await triggerSyncAndWait();
    expect(readVaultFile(vaultB, "Note.md")).toBe("Baseline");

    // 3. Vault A edits Note.md -> "Edit from A" and syncs
    await switchToVault(vaultA);
    await writeVaultFile(vaultA, "Note.md", "Edit from A", Date.now() + 2000);
    await triggerSyncAndWait();

    // 4. Vault B edits Note.md -> "Edit from B" without syncing first, then syncs
    await switchToVault(vaultB);
    await writeVaultFile(vaultB, "Note.md", "Edit from B", Date.now() + 4000);
    const conflictSync = await triggerSyncAndWait();

    expect(
      conflictSync.notices.some((msg) => msg.includes("1 conflict copy"))
    ).toBe(true);

    const diskFilesB = listVaultMarkdownFilesOnDisk(vaultB);
    expect(diskFilesB).toHaveLength(2);
    expect(diskFilesB).toContain("Note.md");
    const conflictCopyName = diskFilesB.find((f) => CONFLICT_COPY_RE.test(f));
    expect(conflictCopyName).toBeDefined();

    const explorerFilesB = await listFileExplorerPaths();
    expect(explorerFilesB).toContain("Note.md");
    expect(explorerFilesB).toContain(conflictCopyName!);

    const contentsB = [
      readVaultFile(vaultB, "Note.md"),
      readVaultFile(vaultB, conflictCopyName!),
    ].sort();
    expect(contentsB).toEqual(["Edit from A", "Edit from B"]);

    // 5. Second sync in Vault B is idempotent (no new conflict copies)
    const secondSyncB = await triggerSyncAndWait();
    expect(
      secondSyncB.notices.some((msg) => msg.includes("conflict copy"))
    ).toBe(false);
    expect(listVaultMarkdownFilesOnDisk(vaultB)).toEqual(diskFilesB);

    // 6. Sync Vault A and verify convergence
    await switchToVault(vaultA);
    await triggerSyncAndWait();

    const diskFilesA = listVaultMarkdownFilesOnDisk(vaultA);
    expect(diskFilesA).toEqual(diskFilesB);
    expect(readVaultFile(vaultA, "Note.md")).toBe(
      readVaultFile(vaultB, "Note.md")
    );
    expect(readVaultFile(vaultA, conflictCopyName!)).toBe(
      readVaultFile(vaultB, conflictCopyName!)
    );

    return { vaultA, vaultB, conflictCopyName: conflictCopyName! };
  }

  it("Case 2 (unencrypted): Both-sides modified conflict preserves both versions and converges", async () => {
    await runModifiedConflictScenario();
  });

  it("Case 2 (E2E encrypted): Both-sides modified conflict preserves both versions and converges", async () => {
    await runModifiedConflictScenario({
      password: "myna-e2e-strong-test-password",
    });
  });

  it("Case 3: Both-sides created daily note clash preserves both versions", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("conflict-created");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("case3-a"));
    const vaultB = trackVault(createTempVault("case3-b"));

    // Create 2026-12-11.md in Vault A and Vault B before syncing
    await writeVaultFile(vaultA, "2026-12-11.md", "Daily A", Date.now() + 1000);
    await writeVaultFile(vaultB, "2026-12-11.md", "Daily B", Date.now() + 3000);

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, { endpointUrl, token, vaultId });
    await triggerSyncAndWait();

    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, { endpointUrl, token, vaultId });
    const syncB = await triggerSyncAndWait();

    expect(syncB.notices.some((msg) => msg.includes("1 conflict copy"))).toBe(
      true
    );

    const diskFilesB = listVaultMarkdownFilesOnDisk(vaultB);
    expect(diskFilesB).toHaveLength(2);
    expect(diskFilesB).toContain("2026-12-11.md");
    const conflictDaily = diskFilesB.find((f) => DAILY_CONFLICT_RE.test(f));
    expect(conflictDaily).toBeDefined();

    const contentsB = [
      readVaultFile(vaultB, "2026-12-11.md"),
      readVaultFile(vaultB, conflictDaily!),
    ].sort();
    expect(contentsB).toEqual(["Daily A", "Daily B"]);

    // Sync Vault A to converge
    await switchToVault(vaultA);
    await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vaultA)).toEqual(diskFilesB);
  });

  it("Case 4: Conflict on an existing conflict copy replaces timestamp suffix without cascading chains", async () => {
    const { vaultA, vaultB, conflictCopyName } =
      await runModifiedConflictScenario();

    // Edit the conflict copy file in Vault A and sync
    await writeVaultFile(
      vaultA,
      conflictCopyName,
      "Conflict copy edit A",
      Date.now() + 6000
    );
    await triggerSyncAndWait();

    // Wait >1s so the new conflict timestamp differs from the existing one
    await new Promise((r) => setTimeout(r, 1200));

    // Edit the same conflict copy file in Vault B without syncing first, then sync
    await switchToVault(vaultB);
    await writeVaultFile(
      vaultB,
      conflictCopyName,
      "Conflict copy edit B",
      Date.now() + 8000
    );
    const syncB = await triggerSyncAndWait();
    expect(syncB.notices.some((msg) => msg.includes("1 conflict copy"))).toBe(
      true
    );

    const diskFilesB = listVaultMarkdownFilesOnDisk(vaultB);
    expect(diskFilesB.length).toBe(3);

    // Every conflict file must match single `(conflict YYYY-MM-DD-HHMMSS)` — never `(conflict ...)(conflict ...)`
    for (const fileName of diskFilesB) {
      const matches = fileName.match(CONFLICT_SUFFIX_GLOBAL_RE);
      if (fileName !== "Note.md") {
        expect(CONFLICT_COPY_RE.test(fileName)).toBe(true);
        expect(matches?.length).toBe(1);
      }
    }

    const contentsForConflictFiles = diskFilesB
      .filter((f) => f !== "Note.md")
      .map((f) => readVaultFile(vaultB, f))
      .sort();
    expect(contentsForConflictFiles).toEqual([
      "Conflict copy edit A",
      "Conflict copy edit B",
    ]);

    // Sync Vault A and verify convergence
    await switchToVault(vaultA);
    await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vaultA)).toEqual(diskFilesB);
  });
});
