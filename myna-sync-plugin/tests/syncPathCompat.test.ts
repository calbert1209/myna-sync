import { strict as assert } from "assert";
import Module from "module";
import { webcrypto } from "node:crypto";
import type { Entity, MynaSyncPluginSettings } from "../src/baseTypes";
import { DEFAULT_REMOTE_CONFIG } from "../src/baseTypes";
import { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import type { InternalDBs, LocalForage } from "../src/localdb";

const obsidianStub = {
  Platform: {
    isWin: false,
    isMacOS: false,
    isIosApp: false,
    isAndroidApp: false,
    isMobile: false,
    isDesktop: true,
    isDesktopApp: true,
  },
};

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
  failWriteErrorForKey?: (key: string) => Error | undefined;

  constructor(kind = "in-memory") {
    super();
    this.kind = kind;
  }

  seedFile(key: string, text: string, mtime = 1000): void {
    const buf = new TextEncoder().encode(text).buffer as ArrayBuffer;
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = `${parts.slice(0, i).join("/")}/`;
      if (!this.items.has(folder)) {
        this.items.set(folder, {
          content: new ArrayBuffer(0),
          mtime,
          ctime: mtime,
          isFolder: true,
        });
      }
    }
    this.items.set(key, {
      content: buf,
      mtime,
      ctime: mtime,
      isFolder: false,
    });
  }

  hasKey(key: string): boolean {
    return this.items.has(key);
  }

  readText(key: string): string | undefined {
    const item = this.items.get(key);
    if (!item || item.isFolder) {
      return undefined;
    }
    return new TextDecoder().decode(item.content);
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
        synthesizedFolder: false,
      });
    }
    return out;
  }

  async walkPartial(): Promise<Entity[]> {
    return (await this.walk()).slice(0, 10);
  }

  async stat(key: string): Promise<Entity> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`Not found: ${key}`);
    }
    return {
      key,
      keyRaw: key,
      size: item.isFolder ? 0 : item.content.byteLength,
      sizeRaw: item.isFolder ? 0 : item.content.byteLength,
      mtimeCli: item.mtime,
      mtimeSvr: item.mtime,
      ctimeCli: item.ctime,
      synthesizedFolder: false,
    };
  }

  async mkdir(key: string, mtime = Date.now(), ctime = mtime): Promise<Entity> {
    const err = this.failWriteErrorForKey?.(key);
    if (err) {
      throw err;
    }
    if (!this.items.has(key)) {
      this.items.set(key, {
        content: new ArrayBuffer(0),
        mtime,
        ctime,
        isFolder: true,
      });
    }
    return await this.stat(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const err = this.failWriteErrorForKey?.(key);
    if (err) {
      throw err;
    }
    this.items.set(key, {
      content,
      mtime,
      ctime,
      isFolder: false,
    });
    return await this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.items.get(key);
    if (!item) {
      throw new Error(`Not found: ${key}`);
    }
    return item.content;
  }

  async rename(key1: string, key2: string): Promise<void> {
    const item = this.items.get(key1);
    if (item) {
      this.items.set(key2, item);
      this.items.delete(key1);
    }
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
}

const makeSettings = (password = ""): MynaSyncPluginSettings => ({
  remote: { ...DEFAULT_REMOTE_CONFIG, vaultId: "test-vault" },
  password,
  serviceType: "myna",
  concurrency: 2,
  protectModifyPercentage: 100,
  conflictAction: "keep_both",
  syncDirection: "bidirectional",
  encryptionMethod: "openssl-base64",
});

describe("syncer cross-platform filename resilience", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let syncer: typeof import("../src/sync").syncer;
  let prevCrypto: unknown;
  let origWindow: unknown;

  before(() => {
    prevCrypto = (globalThis as { crypto?: unknown }).crypto;
    if (!(globalThis as { crypto?: unknown }).crypto) {
      Object.defineProperty(globalThis, "crypto", {
        value: webcrypto,
        configurable: true,
      });
    }
    origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      crypto: webcrypto,
      moment: (ts: number) => ({
        format: () => new Date(ts).toISOString(),
      }),
    };

    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    origLoad = mod._load;
    mod._load = function (request: string, parent: unknown, isMain: boolean) {
      if (request === "obsidian") {
        return obsidianStub;
      }
      return origLoad.call(this, request, parent, isMain);
    };

    ({ syncer } = require("../src/sync"));
  });

  after(() => {
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
    if (prevCrypto === undefined) {
      delete (globalThis as { crypto?: unknown }).crypto;
    } else {
      Object.defineProperty(globalThis, "crypto", {
        value: prevCrypto,
        configurable: true,
      });
    }
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  it("skips Windows-illegal remote files without aborting and never deletes them on next sync", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
    const db = createInMemoryDBs();
    const settings = makeSettings("");

    fsLocal.seedFile("initial.md", "hello", 1000);
    fsRemote.seedFile("ok.md", "ok content", 2000);
    fsRemote.seedFile("bad:file.md", "colon content", 2000);
    fsRemote.seedFile("Folder/CON.md", "reserved content", 2000);

    const winPlatform = { isWin: true, isMacOS: false, isIosApp: false };
    const errors: Error[] = [];

    const res1 = await syncer(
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
      () => "too many modifications",
      () => {},
      undefined,
      async (_s, err) => {
        errors.push(err);
      },
      undefined,
      undefined,
      undefined,
      winPlatform
    );

    assert.equal(errors.length, 0);
    assert.equal(fsLocal.hasKey("ok.md"), true);
    assert.equal(fsLocal.hasKey("bad:file.md"), false);
    assert.equal(fsLocal.hasKey("Folder/CON.md"), false);
    assert.equal(fsRemote.hasKey("bad:file.md"), true);
    assert.equal(fsRemote.hasKey("Folder/CON.md"), true);
    assert.equal(res1.skippedIncompatiblePaths.length, 2);
    assert.deepEqual(res1.skippedIncompatiblePaths.map((s) => s.path).sort(), [
      "Folder/CON.md",
      "bad:file.md",
    ]);

    // Second sync must NOT treat skipped files as locally deleted
    const res2 = await syncer(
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
      () => "too many modifications",
      () => {},
      undefined,
      async (_s, err) => {
        errors.push(err);
      },
      undefined,
      undefined,
      undefined,
      winPlatform
    );

    assert.equal(errors.length, 0);
    assert.equal(fsRemote.hasKey("bad:file.md"), true);
    assert.equal(fsRemote.hasKey("Folder/CON.md"), true);
    assert.equal(res2.skippedIncompatiblePaths.length, 2);
  });

  it("validates E2EE remote paths after decrypting keyEnc -> key", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const password = "strong-test-password";
    const fsEncrypt = new FakeFsEncrypt(fsRemote, password, "openssl-base64");
    const db = createInMemoryDBs();
    const settings = makeSettings(password);

    fsLocal.seedFile("local-ok.md", "local", 1000);
    await fsEncrypt.walk();
    await fsEncrypt.writeFile(
      "good.md",
      new TextEncoder().encode("good").buffer as ArrayBuffer,
      2000,
      2000
    );
    await fsEncrypt.writeFile(
      "bad?.md",
      new TextEncoder().encode("bad").buffer as ArrayBuffer,
      2000,
      2000
    );

    const winPlatform = { isWin: true, isMacOS: false, isIosApp: false };
    const errors: Error[] = [];

    const res = await syncer(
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
      () => "too many modifications",
      () => {},
      undefined,
      async (_s, err) => {
        errors.push(err);
      },
      undefined,
      undefined,
      undefined,
      winPlatform
    );

    assert.equal(errors.length, 0);
    assert.equal(fsLocal.hasKey("good.md"), true);
    assert.equal(fsLocal.hasKey("bad?.md"), false);
    assert.equal(res.skippedIncompatiblePaths.length, 1);
    assert.equal(res.skippedIncompatiblePaths[0].path, "bad?.md");
  });

  it("deterministically skips colliding case-folded remote pairs on case-insensitive platforms", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
    const db = createInMemoryDBs();
    const settings = makeSettings("");

    fsLocal.seedFile("seed.md", "seed", 1000);
    fsRemote.seedFile("Note.md", "upper", 2000);
    fsRemote.seedFile("note.md", "lower", 2000);
    fsRemote.seedFile("other.md", "other", 2000);

    const macPlatform = { isWin: false, isMacOS: true, isIosApp: false };
    const errors: Error[] = [];

    const res = await syncer(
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
      () => "too many modifications",
      () => {},
      undefined,
      async (_s, err) => {
        errors.push(err);
      },
      undefined,
      undefined,
      undefined,
      macPlatform
    );

    assert.equal(errors.length, 0);
    assert.equal(fsLocal.hasKey("other.md"), true);
    assert.equal(fsLocal.hasKey("Note.md"), false);
    assert.equal(fsLocal.hasKey("note.md"), false);
    assert.equal(fsRemote.hasKey("Note.md"), true);
    assert.equal(fsRemote.hasKey("note.md"), true);
    assert.deepEqual(res.skippedIncompatiblePaths.map((s) => s.path).sort(), [
      "Note.md",
      "note.md",
    ]);
  });

  it("isolates per-file ENOENT and EINVAL write errors during pull without aborting sync", async () => {
    const fsLocal = new InMemoryFs("local");
    const fsRemote = new InMemoryFs("remote");
    const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
    const db = createInMemoryDBs();
    const settings = makeSettings("");

    fsLocal.seedFile("seed.md", "seed", 1000);
    fsRemote.seedFile("good.md", "good", 2000);
    fsRemote.seedFile("enoent.md", "enoent", 2000);
    fsRemote.seedFile("einval.md", "einval", 2000);

    fsLocal.failWriteErrorForKey = (key) => {
      if (key === "enoent.md") {
        return Object.assign(new Error("ENOENT: no such file or directory"), {
          code: "ENOENT",
        });
      }
      if (key === "einval.md") {
        return Object.assign(new Error("EINVAL: invalid argument"), {
          code: "EINVAL",
        });
      }
      return undefined;
    };

    const linuxPlatform = { isWin: false, isMacOS: false, isIosApp: false };
    const errors: Error[] = [];

    const res = await syncer(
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
      () => "too many modifications",
      () => {},
      undefined,
      async (_s, err) => {
        errors.push(err);
      },
      undefined,
      undefined,
      undefined,
      linuxPlatform
    );

    assert.equal(errors.length, 0);
    assert.equal(fsLocal.hasKey("good.md"), true);
    assert.equal(fsLocal.hasKey("enoent.md"), false);
    assert.equal(fsLocal.hasKey("einval.md"), false);
    assert.equal(fsRemote.hasKey("enoent.md"), true);
    assert.equal(fsRemote.hasKey("einval.md"), true);
    assert.deepEqual(res.skippedIncompatiblePaths.map((s) => s.path).sort(), [
      "einval.md",
      "enoent.md",
    ]);
  });
});
