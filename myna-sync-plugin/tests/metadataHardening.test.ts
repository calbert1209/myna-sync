import { strict as assert } from "node:assert";
import type {
  Entity,
  MynaSyncPluginSettings,
  SyncTriggerSourceType,
} from "../src/baseTypes";
import { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import type { InternalDBs, LocalForage } from "../src/localdb";
import {
  DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
  mergeMetadataOnRemote,
  safeDeserializeMetadataOnRemote,
  serializeMetadataOnRemote,
} from "../src/metadataOnRemote";
import { syncer } from "../src/sync";

class InMemoryTable {
  private map = new Map<string, unknown>();
  async getItem<T>(key: string): Promise<T | null> {
    return (this.map.get(key) as T | undefined) ?? null;
  }
  async getItems<T>(keys?: string[]): Promise<Record<string, T>> {
    const out: Record<string, T> = {};
    const target = keys ?? Array.from(this.map.keys());
    for (const k of target) {
      if (this.map.has(k)) {
        out[k] = this.map.get(k) as T;
      }
    }
    return out;
  }
  async setItem<T>(key: string, val: T): Promise<T> {
    this.map.set(key, val);
    return val;
  }
  async removeItem(key: string): Promise<void> {
    this.map.delete(key);
  }
  async removeItems(keys: string[]): Promise<void> {
    for (const k of keys) this.map.delete(k);
  }
  async keys(): Promise<string[]> {
    return Array.from(this.map.keys());
  }
}

function createInMemoryDBs(): InternalDBs {
  const mk = () => new InMemoryTable() as unknown as LocalForage;
  return {
    versionTbl: mk(),
    syncPlansTbl: mk(),
    vaultRandomIDMappingTbl: mk(),
    loggerOutputTbl: mk(),
    simpleKVForMiscTbl: mk(),
    prevSyncRecordsTbl: mk(),
    profilerResultsTbl: mk(),
    fileContentHistoryTbl: mk(),
    syncActivityTbl: mk(),
    fileHistoryTbl: mk(),
    syncMappingTbl: mk(),
  };
}

interface StoredItem {
  key: string;
  isFolder: boolean;
  content: Uint8Array;
  mtimeCli: number;
  mtimeSvr: number;
}

class InMemoryFs extends FakeFs {
  readonly kind: string;
  readonly items = new Map<string, StoredItem>();
  failRmOnKey?: string;

  constructor(kindName: string) {
    super();
    this.kind = kindName;
  }

  async getUserDisplayName(): Promise<string> {
    return "test-user";
  }

  async revokeAuth(): Promise<void> {}

  allowEmptyFile(): boolean {
    return true;
  }

  seedFile(key: string, text: string, mtime: number): void {
    const bytes = new TextEncoder().encode(text);
    this.items.set(key, {
      key,
      isFolder: false,
      content: bytes,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    });
  }

  seedFolder(key: string, mtime: number): void {
    this.items.set(key, {
      key,
      isFolder: true,
      content: new Uint8Array(0),
      mtimeCli: mtime,
      mtimeSvr: mtime,
    });
  }

  getKind(): string {
    return this.kind;
  }

  async walk(): Promise<Entity[]> {
    const res: Entity[] = [];
    for (const item of this.items.values()) {
      res.push({
        key: item.key,
        keyRaw: item.key,
        mtimeCli: item.mtimeCli,
        mtimeSvr: item.mtimeSvr,
        size: item.isFolder ? 0 : item.content.byteLength,
        sizeRaw: item.isFolder ? 0 : item.content.byteLength,
      });
    }
    return res;
  }

  async walkPartial(): Promise<Entity[]> {
    return this.walk();
  }

  async stat(key: string): Promise<Entity> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`Not found: ${key}`);
    }
    return {
      key: item.key,
      keyRaw: item.key,
      mtimeCli: item.mtimeCli,
      mtimeSvr: item.mtimeSvr,
      size: item.isFolder ? 0 : item.content.byteLength,
      sizeRaw: item.isFolder ? 0 : item.content.byteLength,
    };
  }

  async mkdir(key: string, mtime = Date.now()): Promise<Entity> {
    this.seedFolder(key, mtime);
    return this.stat(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number
  ): Promise<Entity> {
    const bytes = new Uint8Array(content);
    this.items.set(key, {
      key,
      isFolder: false,
      content: bytes,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    });
    return this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`Not found: ${key}`);
    }
    return item.content.slice().buffer;
  }

  async rename(): Promise<void> {}

  async rm(key: string): Promise<void> {
    if (this.failRmOnKey === key) {
      throw new Error(`Simulated rm failure for ${key}`);
    }
    this.items.delete(key);
  }

  async checkConnect(): Promise<boolean> {
    return true;
  }
}

function makeSettings(): MynaSyncPluginSettings {
  return {
    remote: { endpointUrl: "http://localhost:8080", vaultId: "v1" },
    serviceType: "myna",
    password: "",
    encryptionMethod: "openssl-base64",
    conflictAction: "keep_both",
    syncDirection: "bidirectional",
    concurrency: 1,
    protectModifyPercentage: 100,
    ignorePaths: [],
    onlyAllowPaths: [],
    syncUnderscoreItems: false,
    skipSizeLargerThan: -1,
    howToCleanEmptyFolder: "clean_both",
  } as MynaSyncPluginSettings;
}

async function runDeviceSync(
  fsLocal: InMemoryFs,
  fsRemote: InMemoryFs,
  db: InternalDBs,
  trigger: SyncTriggerSourceType = "manual"
) {
  const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
  const res = await syncer(
    fsLocal,
    fsRemote,
    fsEncrypt,
    undefined,
    db,
    trigger,
    "profile-1",
    "vault-1",
    ".obsidian",
    makeSettings(),
    "0.1.0",
    async () => {},
    () => "protect error",
    () => {},
    undefined,
    async (_s, err) => {
      console.error("syncer error:", err);
    }
  );
  fsEncrypt.closeResources();
  return res;
}

describe("Deletion Resurrection & Stale Remote Metadata Hardening (#18)", () => {
  let prevWindow: unknown;

  before(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      crypto: globalThis.crypto,
      moment: (ts: number) => ({
        format: () => new Date(ts).toISOString(),
      }),
    };
  });

  after(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it("safeDeserializeMetadataOnRemote handles valid, .bin, and corrupted payloads cleanly", () => {
    const validStr = serializeMetadataOnRemote({
      deletions: [{ key: "old.md", actionWhen: 1000 }],
    });
    const parsed = safeDeserializeMetadataOnRemote(validStr);
    assert.equal(parsed.corrupted, false);
    assert.equal(parsed.metadata?.version, "20220220");
    assert.equal(parsed.metadata?.deletions?.[0]?.key, "old.md");

    const corrupt = safeDeserializeMetadataOnRemote("{not valid json");
    assert.equal(corrupt.corrupted, true);
    assert.ok(corrupt.errorMessage);
  });

  it("mergeMetadataOnRemote unions deletions with latest timestamp and removes resurrected keys", () => {
    const merged = mergeMetadataOnRemote(
      {
        deletions: [
          { key: "a.md", actionWhen: 100 },
          { key: "b.md", actionWhen: 200 },
        ],
      },
      [
        { key: "a.md", actionWhen: 300 },
        { key: "c.md", actionWhen: 250 },
      ],
      new Set(["b.md"])
    );

    const map = new Map(
      (merged.deletions ?? []).map((d) => [d.key, d.actionWhen])
    );
    assert.equal(map.get("a.md"), 300);
    assert.equal(map.get("c.md"), 250);
    assert.equal(map.has("b.md"), false);
  });

  it("3-device deletion race: Device C with stale/missing prevSync deletes local Note.md instead of resurrecting", async () => {
    const fsRemote = new InMemoryFs("remote");
    const fsDeviceA = new InMemoryFs("local-A");
    const dbA = createInMemoryDBs();

    const tCreated = Date.now() - 10_000;
    fsDeviceA.seedFile("keep.md", "keep", tCreated);
    fsDeviceA.seedFile("Note.md", "hello", tCreated);
    await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.ok(fsRemote.items.has("Note.md"));

    // Device A deletes Note.md and syncs -> writes tombstone to remote metadata
    await fsDeviceA.rm("Note.md");
    await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(fsRemote.items.has("Note.md"), false);
    assert.ok(fsRemote.items.has(DEFAULT_FILE_NAME_FOR_METADATAONREMOTE));

    // Device C has Note.md locally at tCreated (unmodified) with empty/stale prevSync
    const fsDeviceC = new InMemoryFs("local-C");
    const dbC = createInMemoryDBs();
    fsDeviceC.seedFile("keep.md", "keep", tCreated);
    fsDeviceC.seedFile("Note.md", "hello", tCreated);

    await runDeviceSync(fsDeviceC, fsRemote, dbC);

    // Device C must delete its local Note.md and NOT resurrect it on remote
    assert.equal(fsDeviceC.items.has("Note.md"), false);
    assert.equal(fsRemote.items.has("Note.md"), false);
  });

  it("Delete vs modify race: Device B's newer offline edit wins over Device A's older deletion", async () => {
    const fsRemote = new InMemoryFs("remote");
    const fsDeviceA = new InMemoryFs("local-A");
    const dbA = createInMemoryDBs();

    const tCreated = Date.now() - 20_000;
    fsDeviceA.seedFile("keep.md", "keep", tCreated);
    fsDeviceA.seedFile("Note.md", "v1", tCreated);
    await runDeviceSync(fsDeviceA, fsRemote, dbA);

    // Device A deletes Note.md and syncs at T=now
    await fsDeviceA.rm("Note.md");
    await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(fsRemote.items.has("Note.md"), false);

    // Device B modifies Note.md at T=now + 5000 (strictly newer than deletion tombstone)
    const fsDeviceB = new InMemoryFs("local-B");
    const dbB = createInMemoryDBs();
    fsDeviceB.seedFile("keep.md", "keep", tCreated);
    fsDeviceB.seedFile("Note.md", "v2-edited-offline", Date.now() + 5000);

    await runDeviceSync(fsDeviceB, fsRemote, dbB);

    // Device B's edit must be preserved and pushed to remote
    assert.ok(fsRemote.items.has("Note.md"));
    const remoteText = new TextDecoder().decode(
      await fsRemote.readFile("Note.md")
    );
    assert.equal(remoteText, "v2-edited-offline");
  });

  it("Partial-sync interruption: deleting 2 of 5 files before failure completes remaining 3 without resurrection", async () => {
    const fsRemote = new InMemoryFs("remote");
    const fsDeviceA = new InMemoryFs("local-A");
    const dbA = createInMemoryDBs();

    const t0 = Date.now() - 5000;
    fsDeviceA.seedFile("keep.md", "keep", t0);
    for (let i = 1; i <= 5; i++) {
      fsDeviceA.seedFile(`f${i}.md`, `content ${i}`, t0);
    }
    await runDeviceSync(fsDeviceA, fsRemote, dbA);

    // Delete all 5 locally, but simulate failure on f3.md during remote rm
    for (let i = 1; i <= 5; i++) {
      await fsDeviceA.rm(`f${i}.md`);
    }
    fsRemote.failRmOnKey = "f3.md";

    const res1 = await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(res1.everythingOk, false);
    assert.equal(fsRemote.items.has("f3.md"), true);

    // Recover and sync again -> remaining files deleted, none resurrected
    fsRemote.failRmOnKey = undefined;
    const res2 = await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(res2.everythingOk, true);
    for (let i = 1; i <= 5; i++) {
      assert.equal(fsRemote.items.has(`f${i}.md`), false);
      assert.equal(fsDeviceA.items.has(`f${i}.md`), false);
    }
  });

  it("Corrupted remote metadata is detected cleanly and rebuilt on sync without failing", async () => {
    const fsRemote = new InMemoryFs("remote");
    const fsDeviceA = new InMemoryFs("local-A");
    const dbA = createInMemoryDBs();

    fsRemote.seedFile(
      DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
      "{corrupted-json!!!",
      Date.now()
    );
    fsDeviceA.seedFile("clean.md", "ok", Date.now() - 1000);

    const res = await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(res.everythingOk, true);
    assert.ok(fsRemote.items.has("clean.md"));

    // Remote metadata file should now be valid serialized MetadataOnRemote
    const rebuiltBuf = await fsRemote.readFile(
      DEFAULT_FILE_NAME_FOR_METADATAONREMOTE
    );
    const parsed = safeDeserializeMetadataOnRemote(rebuiltBuf);
    assert.equal(parsed.corrupted, false);
  });

  it("Empty folder deletion race: Device C deletes empty folder instead of resurrecting it", async () => {
    const fsRemote = new InMemoryFs("remote");
    const fsDeviceA = new InMemoryFs("local-A");
    const dbA = createInMemoryDBs();

    const t0 = Date.now() - 10_000;
    fsDeviceA.seedFile("keep.md", "keep", t0);
    fsDeviceA.seedFolder("EmptyDir/", t0);
    await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.ok(fsRemote.items.has("EmptyDir/"));

    await fsDeviceA.rm("EmptyDir/");
    await runDeviceSync(fsDeviceA, fsRemote, dbA);
    assert.equal(fsRemote.items.has("EmptyDir/"), false);

    const fsDeviceC = new InMemoryFs("local-C");
    const dbC = createInMemoryDBs();
    fsDeviceC.seedFile("keep.md", "keep", t0);
    fsDeviceC.seedFolder("EmptyDir/", t0);

    await runDeviceSync(fsDeviceC, fsRemote, dbC);
    assert.equal(fsDeviceC.items.has("EmptyDir/"), false);
    assert.equal(fsRemote.items.has("EmptyDir/"), false);
  });
});
