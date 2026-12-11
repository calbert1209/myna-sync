import { strict as assert } from "assert";
import { webcrypto } from "node:crypto";
import type { Entity, MynaSyncPluginSettings } from "../src/baseTypes";
import { DEFAULT_REMOTE_CONFIG } from "../src/baseTypes";
import { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import type { ServerLimits } from "../src/fsRemote";
import type { InternalDBs, LocalForage } from "../src/localdb";
import { computeEffectiveMaxUploadBytes, syncer } from "../src/sync";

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
  allowEmptyFile = () => true;
  private items = new Map<string, StoredItem>();
  private limits: ServerLimits;

  constructor(
    kind = "in-memory",
    limits: ServerLimits = { maxFileMB: undefined, maxFileBytes: undefined }
  ) {
    super();
    this.kind = kind;
    this.limits = limits;
  }

  async fetchServerLimits(): Promise<ServerLimits> {
    return this.limits;
  }

  getServerLimits(): ServerLimits {
    return this.limits;
  }

  seedFile(key: string, size: number, mtime = 1000): void {
    this.items.set(key, {
      content: new ArrayBuffer(size),
      mtime,
      ctime: mtime,
      isFolder: false,
    });
  }

  hasKey(key: string): boolean {
    return this.items.has(key);
  }

  async walk(): Promise<Entity[]> {
    const out: Entity[] = [];
    for (const [key, item] of this.items.entries()) {
      out.push({
        key,
        keyRaw: key,
        size: item.isFolder ? 0 : item.content.byteLength,
        sizeRaw: item.isFolder ? 0 : item.content.byteLength,
        mtimeCli: item.mtime,
        mtimeSvr: item.mtime,
        ctimeCli: item.ctime,
        synthesizedFolder: item.isFolder,
      });
    }
    return out;
  }

  async walkPartial(): Promise<Entity[]> {
    return this.walk();
  }

  async stat(key: string): Promise<Entity> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`stat missing key=${key}`);
    }
    return {
      key,
      keyRaw: key,
      size: item.isFolder ? 0 : item.content.byteLength,
      sizeRaw: item.isFolder ? 0 : item.content.byteLength,
      mtimeCli: item.mtime,
      mtimeSvr: item.mtime,
      ctimeCli: item.ctime,
      synthesizedFolder: item.isFolder,
    };
  }

  async mkdir(key: string, mtime = Date.now(), ctime = mtime): Promise<Entity> {
    this.items.set(key, {
      content: new ArrayBuffer(0),
      mtime,
      ctime,
      isFolder: true,
    });
    return this.stat(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    if (
      this.limits.maxFileBytes !== undefined &&
      content.byteLength > this.limits.maxFileBytes
    ) {
      throw new Error(`HTTP 413: ${key} exceeds server maxFileMB`);
    }
    this.items.set(key, {
      content: content.slice(0),
      mtime,
      ctime,
      isFolder: false,
    });
    return this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`readFile missing key=${key}`);
    }
    return item.content.slice(0);
  }

  async rename(): Promise<void> {}
  async rm(key: string): Promise<void> {
    this.items.delete(key);
  }
  async checkConnect(): Promise<boolean> {
    return true;
  }
  async getUserDisplayName(): Promise<string> {
    return "test";
  }
  async revokeAuth(): Promise<void> {}
}

function makeSettings(
  overrides: Partial<MynaSyncPluginSettings> = {}
): MynaSyncPluginSettings {
  return {
    serviceType: "myna",
    remote: { ...DEFAULT_REMOTE_CONFIG, endpointUrl: "https://myna.test" },
    password: "",
    passwordSecretId: "",
    encryptionMethod: "openssl-base64",
    concurrency: 2,
    syncUnderscoreItems: false,
    protectModifyPercentage: 100,
    conflictAction: "keep_both",
    syncDirection: "bidirectional",
    skipSizeLargerThan: -1,
    ...overrides,
  };
}

describe("Server maxFileMB upload limit alignment", () => {
  let origWindow: unknown;

  before(() => {
    origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      crypto: webcrypto,
      moment: (ts: number) => ({
        format: () => new Date(ts).toISOString(),
      }),
    };
  });

  after(() => {
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  it("computes effective max upload bytes using min(user, server) and treats 0/undefined as unbounded", () => {
    assert.equal(computeEffectiveMaxUploadBytes(-1, undefined), -1);
    assert.equal(computeEffectiveMaxUploadBytes(-1, 0), -1);
    assert.equal(
      computeEffectiveMaxUploadBytes(-1, 5 * 1024 * 1024),
      5 * 1024 * 1024
    );
    assert.equal(
      computeEffectiveMaxUploadBytes(10 * 1000 * 1000, 5 * 1024 * 1024),
      5 * 1024 * 1024
    );
    assert.equal(
      computeEffectiveMaxUploadBytes(1 * 1000 * 1000, 5 * 1024 * 1024),
      1 * 1000 * 1000
    );
  });

  it("skips unencrypted files exceeding server maxFileMB gracefully without hitting 413", async () => {
    const db = createInMemoryDBs();
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("myna", {
      maxFileMB: 1,
      maxFileBytes: 1024 * 1024,
    });
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");

    fsLocal.seedFile("small.md", 512);
    // 1_000_500 bytes is < 1_048_576 (1 MiB) so it should upload
    fsLocal.seedFile("under-mib.bin", 1_000_500);
    // 1_048_577 bytes is > 1_048_576 (1 MiB) so it must be skipped pre-upload
    fsLocal.seedFile("over-mib.bin", 1024 * 1024 + 1);

    const errors: Error[] = [];
    const res = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db,
      "manual",
      "default",
      "vault-1",
      ".obsidian",
      makeSettings(),
      "0.1.0",
      async () => {},
      () => "",
      () => {},
      async () => {},
      async (_s, err) => {
        errors.push(err);
      }
    );

    assert.equal(
      errors.length,
      0,
      `Unexpected sync errors: ${errors.map((e) => e.message).join("; ")}`
    );
    assert.equal(fsRemote.hasKey("small.md"), true);
    assert.equal(fsRemote.hasKey("under-mib.bin"), true);
    assert.equal(fsRemote.hasKey("over-mib.bin"), false);
    assert.deepEqual(res.skippedTooLargeFiles, ["over-mib.bin"]);
    assert.equal(res.serverMaxFileMB, 1);
  });

  it("catches E2EE encryption size overhead pre-upload when plaintext is just under maxFileMB", async () => {
    const db = createInMemoryDBs();
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("myna", {
      maxFileMB: 1,
      maxFileBytes: 1024 * 1024,
    });
    const fsEncrypt = new FakeFsEncrypt(
      fsRemote,
      "e2ee-pass",
      "openssl-base64"
    );

    // 1024*1024 - 16 = 1_048_560 bytes plaintext (< 1 MiB),
    // but OpenSSL AES-CBC adds 16-byte Salted__+salt + 16-byte PKCS#7 padding = 1_048_592 (> 1 MiB)
    fsLocal.seedFile("boundary.bin", 1024 * 1024 - 16);
    fsLocal.seedFile("ok.md", 100);

    const errors: Error[] = [];
    const res = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db,
      "manual",
      "default",
      "vault-1",
      ".obsidian",
      makeSettings({ password: "e2ee-pass" }),
      "0.1.0",
      async () => {},
      () => "",
      () => {},
      async () => {},
      async (_s, err) => {
        errors.push(err);
      }
    );

    assert.equal(
      errors.length,
      0,
      `Unexpected sync errors: ${errors.map((e) => e.message).join("; ")}`
    );
    assert.deepEqual(res.skippedTooLargeFiles, ["boundary.bin"]);
    assert.equal((await fsEncrypt.walk()).length, 1);
  });

  it("does not skip files when server returns maxFileMB: 0 (unlimited)", async () => {
    const db = createInMemoryDBs();
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("myna", {
      maxFileMB: 0,
      maxFileBytes: undefined,
    });
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");

    fsLocal.seedFile("big.bin", 2 * 1024 * 1024);

    const res = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db,
      "manual",
      "default",
      "vault-1",
      ".obsidian",
      makeSettings(),
      "0.1.0",
      async () => {},
      () => "",
      () => {},
      async () => {}
    );

    assert.equal(fsRemote.hasKey("big.bin"), true);
    assert.deepEqual(res.skippedTooLargeFiles, []);
    assert.equal(res.serverMaxFileMB, 0);
  });
});
