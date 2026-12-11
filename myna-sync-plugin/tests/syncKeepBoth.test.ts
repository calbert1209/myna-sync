import { strict as assert } from "assert";
import type { Entity, MynaSyncPluginSettings } from "../src/baseTypes";
import { DEFAULT_REMOTE_CONFIG } from "../src/baseTypes";
import { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import type { InternalDBs, LocalForage } from "../src/localdb";
import { syncer } from "../src/sync";

class InMemoryTable {
  private store = new Map<string, unknown>();

  async getItem<T>(key: string): Promise<T | null> {
    return this.store.has(key) ? (this.store.get(key) as T) : null;
  }

  async setItem<T>(key: string, value: T): Promise<T> {
    this.store.set(key, value);
    return value;
  }

  async removeItem(key: string): Promise<void> {
    this.store.delete(key);
  }

  async removeItems(keys: string[]): Promise<void> {
    for (const k of keys) {
      this.store.delete(k);
    }
  }

  async keys(): Promise<string[]> {
    return Array.from(this.store.keys());
  }

  async getItems(keys?: string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const targetKeys = keys ?? Array.from(this.store.keys());
    for (const k of targetKeys) {
      if (this.store.has(k)) {
        out[k] = this.store.get(k);
      }
    }
    return out;
  }

  async clear(): Promise<void> {
    this.store.clear();
  }
}

const createInMemoryDBs = (): InternalDBs =>
  ({
    versionTbl: new InMemoryTable() as unknown as LocalForage,
    syncPlansTbl: new InMemoryTable() as unknown as LocalForage,
    vaultRandomIDMappingTbl: new InMemoryTable() as unknown as LocalForage,
    loggerOutputTbl: new InMemoryTable() as unknown as LocalForage,
    simpleKVForMiscTbl: new InMemoryTable() as unknown as LocalForage,
    prevSyncRecordsTbl: new InMemoryTable() as unknown as LocalForage,
    profilerResultsTbl: new InMemoryTable() as unknown as LocalForage,
    fileContentHistoryTbl: new InMemoryTable() as unknown as LocalForage,
    fileHistoryTbl: new InMemoryTable() as unknown as LocalForage,
    syncMappingTbl: new InMemoryTable() as unknown as LocalForage,
  }) as InternalDBs;

interface StoredItem {
  content: ArrayBuffer;
  mtime: number;
  ctime: number;
  isFolder: boolean;
}

class InMemoryFs extends FakeFs {
  kind: string;
  private items = new Map<string, StoredItem>();

  constructor(kind = "in-memory") {
    super();
    this.kind = kind;
  }

  seedFile(
    key: string,
    text: string,
    mtime: number,
    ctime: number = mtime
  ): void {
    const buf = new TextEncoder().encode(text).buffer as ArrayBuffer;
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = `${parts.slice(0, i).join("/")}/`;
      if (!this.items.has(folder)) {
        this.items.set(folder, {
          content: new ArrayBuffer(0),
          mtime,
          ctime,
          isFolder: true,
        });
      }
    }
    this.items.set(key, {
      content: buf,
      mtime,
      ctime,
      isFolder: false,
    });
  }

  readText(key: string): string | undefined {
    const item = this.items.get(key);
    if (!item || item.isFolder) {
      return undefined;
    }
    return new TextDecoder().decode(item.content);
  }

  listFileKeys(): string[] {
    return Array.from(this.items.entries())
      .filter(([, v]) => !v.isFolder)
      .map(([k]) => k)
      .sort();
  }

  private toEntity(key: string, item: StoredItem): Entity {
    return {
      key,
      keyRaw: key,
      mtimeCli: item.mtime,
      ctimeCli: item.ctime,
      mtimeSvr: item.mtime,
      size: item.isFolder ? 0 : item.content.byteLength,
      sizeRaw: item.isFolder ? 0 : item.content.byteLength,
    };
  }

  async walk(): Promise<Entity[]> {
    return Array.from(this.items.entries()).map(([k, v]) =>
      this.toEntity(k, v)
    );
  }

  async walkPartial(): Promise<Entity[]> {
    return await this.walk();
  }

  async stat(key: string): Promise<Entity> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`not found: ${key}`);
    }
    return this.toEntity(key, item);
  }

  async mkdir(key: string, mtime = Date.now(), ctime = mtime): Promise<Entity> {
    const item: StoredItem = {
      content: new ArrayBuffer(0),
      mtime,
      ctime,
      isFolder: true,
    };
    this.items.set(key, item);
    return this.toEntity(key, item);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const copy = content.slice(0);
    const item: StoredItem = {
      content: copy,
      mtime,
      ctime,
      isFolder: false,
    };
    this.items.set(key, item);
    return this.toEntity(key, item);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.items.get(key);
    if (!item || item.isFolder) {
      throw new Error(`not found: ${key}`);
    }
    return item.content.slice(0);
  }

  async rename(key1: string, key2: string): Promise<void> {
    const item = this.items.get(key1);
    if (!item) {
      throw new Error(`not found: ${key1}`);
    }
    this.items.delete(key1);
    this.items.set(key2, item);
  }

  async rm(key: string): Promise<void> {
    this.items.delete(key);
  }

  async checkConnect(): Promise<boolean> {
    return true;
  }

  async getUserDisplayName(): Promise<string> {
    return "test-user";
  }

  async revokeAuth(): Promise<void> {}

  allowEmptyFile(): boolean {
    return true;
  }
}

const makeSettings = (
  overrides: Partial<MynaSyncPluginSettings> = {}
): MynaSyncPluginSettings => ({
  remote: {
    ...DEFAULT_REMOTE_CONFIG,
    endpointUrl: "https://sync.example.com",
    vaultId: "default",
  },
  passwordSecretId: "",
  serviceType: "myna",
  currLogLevel: "info",
  concurrency: 2,
  syncUnderscoreItems: false,
  ignorePaths: [],
  onlyAllowPaths: [],
  conflictAction: "keep_both",
  protectModifyPercentage: 100,
  syncDirection: "bidirectional",
  encryptionMethod: "openssl-base64",
  ...overrides,
});

describe("syncer keep_both conflict resolution", () => {
  let origWindow: unknown;

  before(() => {
    origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      crypto: globalThis.crypto,
      moment: (x?: number) => ({
        toISOString: () => new Date(x ?? Date.now()).toISOString(),
        format: () => new Date(x ?? Date.now()).toISOString(),
      }),
    };
  });

  after(() => {
    (globalThis as { window?: unknown }).window = origWindow;
  });

  it("preserves both Daily Notes on conflict_created and produces zero ops on immediate second sync", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
    const db = createInMemoryDBs();

    fsLocal.seedFile("Daily/2026-12-11.md", "Device A morning note", 1000);
    fsRemote.seedFile("Daily/2026-12-11.md", "Device B morning note", 2000);

    const settings = makeSettings({ conflictAction: "keep_both" });
    const ops1: string[] = [];

    const result1 = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db,
      "manual",
      "profile-1",
      "vault-1",
      ".obsidian",
      settings,
      "0.1.0",
      async () => {},
      () => "abort",
      () => {},
      undefined,
      async (_s, err) => {
        throw err;
      },
      undefined,
      undefined,
      (_s: unknown, _c: number, _t: number, key: string, decision: string) => {
        ops1.push(`${key}:${decision}`);
      }
    );

    assert.equal(result1.conflictCopyCount, 1);
    assert.equal(
      fsLocal.readText("Daily/2026-12-11.md"),
      "Device B morning note"
    );
    assert.equal(
      fsRemote.readText("Daily/2026-12-11.md"),
      "Device B morning note"
    );

    const localKeys = fsLocal.listFileKeys();
    const remoteKeys = fsRemote.listFileKeys();
    assert.equal(localKeys.length, 2);
    assert.deepEqual(localKeys, remoteKeys);

    const conflictKey = localKeys.find((k) => k !== "Daily/2026-12-11.md")!;
    assert.match(
      conflictKey,
      /^Daily\/2026-12-11 \(conflict \d{4}-\d{2}-\d{2}-\d{6}\)\.md$/
    );
    assert.equal(fsLocal.readText(conflictKey), "Device A morning note");
    assert.equal(fsRemote.readText(conflictKey), "Device A morning note");

    // Second sync immediately after must produce zero operations
    const ops2: string[] = [];
    const result2 = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db,
      "manual",
      "profile-1",
      "vault-1",
      ".obsidian",
      settings,
      "0.1.0",
      async () => {},
      () => "abort",
      () => {},
      undefined,
      async (_s, err) => {
        throw err;
      },
      undefined,
      undefined,
      (_s: unknown, _c: number, _t: number, key: string, decision: string) => {
        if (
          decision !== "equal" &&
          decision !== "folder_existed_both_then_do_nothing"
        ) {
          ops2.push(`${key}:${decision}`);
        }
      }
    );

    assert.equal(result2.conflictCopyCount, 0);
    assert.deepEqual(ops2, []);
  });

  it("handles conflict_modified under E2EE (FakeFsEncrypt) without keyEnc/prevSync collisions or second-sync ops", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const password = "myna-e2ee-test-password";
    const fsEncrypt1 = new FakeFsEncrypt(fsRemote, password, "openssl-base64");
    const db = createInMemoryDBs();
    const settings = makeSettings({ conflictAction: "keep_both" });

    // Initial sync: seed Note.md on local and sync to encrypted remote
    fsLocal.seedFile("Note.md", "v1 shared", 1000);
    const resInit = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt1,
      undefined,
      db,
      "manual",
      "profile-1",
      "vault-1",
      ".obsidian",
      settings,
      "0.1.0",
      async () => {},
      () => "abort",
      () => {},
      undefined,
      async (_s, err) => {
        throw err;
      }
    );
    assert.equal(resInit.conflictCopyCount, 0);
    assert.equal(fsRemote.listFileKeys().length, 1);
    const origEncKey = fsRemote.listFileKeys()[0];
    assert.notEqual(origEncKey, "Note.md");

    // Both sides modify Note.md independently
    fsLocal.seedFile("Note.md", "v2 local edit", 2000);
    const fsEncryptRemoteWriter = new FakeFsEncrypt(
      fsRemote,
      password,
      "openssl-base64"
    );
    await fsEncryptRemoteWriter.walk(); // populate cacheMap
    await fsEncryptRemoteWriter.writeFile(
      "Note.md",
      new TextEncoder().encode("v2 remote edit").buffer as ArrayBuffer,
      3000,
      1000
    );

    const fsEncrypt2 = new FakeFsEncrypt(fsRemote, password, "openssl-base64");
    const resConflict = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt2,
      undefined,
      db,
      "manual",
      "profile-1",
      "vault-1",
      ".obsidian",
      settings,
      "0.1.0",
      async () => {},
      () => "abort",
      () => {},
      undefined,
      async (_s, err) => {
        throw err;
      }
    );

    assert.equal(resConflict.conflictCopyCount, 1);
    assert.equal(fsLocal.readText("Note.md"), "v2 remote edit");

    const localKeys = fsLocal.listFileKeys();
    assert.equal(localKeys.length, 2);
    const conflictKey = localKeys.find((k) => k !== "Note.md")!;
    assert.match(
      conflictKey,
      /^Note \(conflict \d{4}-\d{2}-\d{2}-\d{6}\)\.md$/
    );
    assert.equal(fsLocal.readText(conflictKey), "v2 local edit");

    // Remote must have 2 distinct encrypted keys (neither is plaintext)
    const remoteEncKeys = fsRemote.listFileKeys();
    assert.equal(remoteEncKeys.length, 2);
    assert.ok(!remoteEncKeys.includes(conflictKey));
    assert.notEqual(remoteEncKeys[0], remoteEncKeys[1]);

    // Immediate second sync under E2EE must produce zero real operations
    const fsEncrypt3 = new FakeFsEncrypt(fsRemote, password, "openssl-base64");
    const opsAfter: string[] = [];
    const resAfter = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt3,
      undefined,
      db,
      "manual",
      "profile-1",
      "vault-1",
      ".obsidian",
      settings,
      "0.1.0",
      async () => {},
      () => "abort",
      () => {},
      undefined,
      async (_s, err) => {
        throw err;
      },
      undefined,
      undefined,
      (_s: unknown, _c: number, _t: number, key: string, decision: string) => {
        if (
          decision !== "equal" &&
          decision !== "folder_existed_both_then_do_nothing"
        ) {
          opsAfter.push(`${key}:${decision}`);
        }
      }
    );

    assert.equal(resAfter.conflictCopyCount, 0);
    assert.deepEqual(opsAfter, []);
  });
});
