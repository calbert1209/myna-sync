import { strict as assert } from "assert";
import Module from "module";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type { RemoteConfig } from "../src/baseTypes";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}

type RequestHandler = (
  req: RequestUrlParam
) => Promise<Partial<RequestUrlResponse>> | Partial<RequestUrlResponse>;

let activeHandler: RequestHandler = async () => ({
  status: 200,
  headers: {},
  arrayBuffer: new ArrayBuffer(0),
  text: "",
  json: {},
});

const recordedRequests: RecordedRequest[] = [];

const obsidianStub = {
  Platform: {
    isAndroidApp: false,
    isIosApp: false,
    isMobile: false,
    isDesktop: true,
    isDesktopApp: true,
  },
  requireApiVersion: (_version: string) => true,
  requestUrl: async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
    recordedRequests.push({
      url: param.url,
      method: param.method ?? "GET",
      headers: { ...(param.headers ?? {}) },
      body: param.body,
      contentType: param.contentType,
    });
    const res = await activeHandler(param);
    return {
      status: res.status ?? 200,
      headers: res.headers ?? {},
      arrayBuffer: res.arrayBuffer ?? new ArrayBuffer(0),
      text: res.text ?? "",
      json: res.json ?? {},
    };
  },
};

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): Partial<RequestUrlResponse> {
  const text = JSON.stringify(body);
  return {
    status,
    headers: { "Content-Type": "application/json", ...headers },
    text,
    json: body,
    arrayBuffer: new TextEncoder().encode(text).buffer,
  };
}

function makeFilledBuffer(size: number, seedOffset = 0): ArrayBuffer {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    buf[i] = (i + seedOffset) % 251;
  }
  return buf.buffer;
}

function createRemoteConfig(
  overrides: Partial<RemoteConfig> = {}
): RemoteConfig {
  return {
    endpointUrl: "https://sync.example.com///",
    authToken: "secret-bearer-token",
    authTokenSecretId: "token-secret-id",
    vaultId: "default",
    ...overrides,
  };
}

describe("FakeFsRemote tests", () => {
  let origLoad: (request: string, parent: unknown, isMain: boolean) => unknown;
  let FakeFsRemote: typeof import("../src/fsRemote").FakeFsRemote;
  let classifyConnectionError: typeof import("../src/fsRemote").classifyConnectionError;

  const clearCachedModules = () => {
    for (const rel of ["../src/fsRemote", "../src/fsGetter", "../src/misc"]) {
      try {
        delete require.cache[require.resolve(rel)];
      } catch {
        // ignore if not loaded
      }
    }
  };

  before(() => {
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

    clearCachedModules();
    ({ FakeFsRemote, classifyConnectionError } = require("../src/fsRemote"));
  });

  after(() => {
    clearCachedModules();
    const mod = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    mod._load = origLoad;
  });

  beforeEach(() => {
    recordedRequests.length = 0;
  });

  it("normalizes endpointUrl trailing slashes and defaults empty vaultId to 'default'", () => {
    const fs = new FakeFsRemote(
      createRemoteConfig({
        endpointUrl: "https://myna.dev/api///",
        vaultId: "  ",
      })
    );
    assert.equal(fs.kind, "myna");
    assert.equal(fs.endpointUrl, "https://myna.dev/api");
    assert.equal(fs.vaultId, "default");
    assert.equal(fs.allowEmptyFile(), true);
  });

  it("auto-creates 'default' vault when GET /v1/vaults is empty", async () => {
    const fs = new FakeFsRemote(createRemoteConfig({ vaultId: "" }));

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      if (req.url.endsWith("/v1/me") && req.method === "GET") {
        return jsonResponse(200, { userId: "alice", maxFileMB: 100 });
      }
      if (req.url.endsWith("/v1/vaults") && req.method === "GET") {
        return jsonResponse(200, { vaults: [] });
      }
      if (req.url.endsWith("/v1/vaults") && req.method === "POST") {
        const parsed = JSON.parse(req.body as string);
        assert.equal(parsed.id, "default");
        return jsonResponse(201, {
          id: "default",
          createdAt: "2026-12-06T00:00:00Z",
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const userId = await fs.getUserDisplayName();
    assert.equal(userId, "alice");
    const ensured = await fs.ensureVault();
    assert.equal(ensured, "default");
    assert.equal(fs.vaultId, "default");

    assert.equal(recordedRequests.length, 3);
    for (const r of recordedRequests) {
      assert.equal(r.headers.Authorization, "Bearer secret-bearer-token");
    }
    assert.equal(recordedRequests[0].url, "https://sync.example.com/v1/me");
    assert.equal(recordedRequests[1].url, "https://sync.example.com/v1/vaults");
    assert.equal(recordedRequests[2].method, "POST");
  });

  it("creates configured vaultId when not present in listVaults", async () => {
    const fs = new FakeFsRemote(createRemoteConfig({ vaultId: "work-vault" }));

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      if (req.url.endsWith("/v1/vaults") && req.method === "GET") {
        return jsonResponse(200, {
          vaults: [{ id: "default", createdAt: "2026-12-01T00:00:00Z" }],
        });
      }
      if (req.url.endsWith("/v1/vaults") && req.method === "POST") {
        const parsed = JSON.parse(req.body as string);
        assert.equal(parsed.id, "work-vault");
        return jsonResponse(201, {
          id: "work-vault",
          createdAt: "2026-12-06T00:00:00Z",
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const ensured = await fs.ensureVault();
    assert.equal(ensured, "work-vault");
    assert.equal(recordedRequests.length, 2);
    assert.equal(recordedRequests[1].method, "POST");
  });

  it("deleteVault sends DELETE /v1/vaults/{vaultId} and handles 204 and errors", async () => {
    const fs = new FakeFsRemote(createRemoteConfig({ vaultId: "default" }));

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      if (
        req.url === "https://sync.example.com/v1/vaults/work%20vault" &&
        req.method === "DELETE"
      ) {
        return {
          status: 204,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (
        req.url === "https://sync.example.com/v1/vaults/bad.vault" &&
        req.method === "DELETE"
      ) {
        return jsonResponse(400, {
          code: "invalid_vault_id",
          message: "invalid vault id",
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await fs.deleteVault("work vault");
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].method, "DELETE");
    assert.equal(
      recordedRequests[0].headers.Authorization,
      "Bearer secret-bearer-token"
    );

    await assert.rejects(() => fs.deleteVault("bad.vault"), /400/);
  });

  it("walks paginated objects and synthesizes folder entities", async () => {
    const fs = new FakeFsRemote(createRemoteConfig({ vaultId: "notes" }));

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      assert.equal(url.pathname, "/v1/vaults/notes/objects");
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return jsonResponse(200, {
          objects: [
            {
              key: "folder/sub/a.md",
              size: 120,
              etag: '"etag-a"',
              mtimeCli: 1733450000123,
              ctimeCli: 1733400000456,
              mtimeSvr: 1733450001000,
            },
          ],
          nextCursor: "page-2",
          truncated: true,
        });
      }
      assert.equal(cursor, "page-2");
      return jsonResponse(200, {
        objects: [
          {
            key: "folder/b.md",
            size: 50,
            etag: '"etag-b"',
            mtimeCli: 1733450005555,
            ctimeCli: 1733400005000,
            mtimeSvr: 1733450006000,
          },
        ],
        nextCursor: "",
        truncated: false,
      });
    };

    const entities = await fs.walk();
    assert.equal(recordedRequests.length, 2);

    const byKey = new Map(entities.map((e) => [e.key, e]));
    assert.equal(byKey.get("folder/sub/a.md")?.mtimeCli, 1733450000123);
    assert.equal(byKey.get("folder/sub/a.md")?.size, 120);
    assert.equal(byKey.get("folder/b.md")?.etag, '"etag-b"');

    const folderEntity = byKey.get("folder/");
    assert.ok(folderEntity);
    assert.equal(folderEntity.synthesizedFolder, true);
    assert.equal(folderEntity.mtimeSvr, 1733450006000);

    const subFolderEntity = byKey.get("folder/sub/");
    assert.ok(subFolderEntity);
    assert.equal(subFolderEntity.synthesizedFolder, true);
    assert.equal(subFolderEntity.mtimeSvr, 1733450001000);
  });

  it("walkPartial passes limit=10 and stops after the first page", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      assert.equal(url.searchParams.get("limit"), "10");
      return jsonResponse(200, {
        objects: [
          {
            key: "first.md",
            size: 10,
            etag: '"e1"',
            mtimeCli: 1733450000001,
            ctimeCli: 1733450000001,
            mtimeSvr: 1733450000002,
          },
        ],
        nextCursor: "ignored-cursor",
        truncated: true,
      });
    };

    const entities = await fs.walkPartial();
    assert.equal(recordedRequests.length, 1);
    assert.equal(entities.length, 1);
    assert.equal(entities[0].key, "first.md");
  });

  it("stats files via HEAD with case-insensitive headers and folders from cache/synth", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      assert.equal(req.method, "HEAD");
      const url = new URL(req.url);
      assert.equal(url.pathname, "/v1/vaults/default/objects");
      assert.equal(url.searchParams.get("key"), "notes/hello world.md");
      return {
        status: 200,
        headers: {
          "content-length": "42",
          etag: '"abc123"',
          "x-myna-mtime-cli": "1733450000999",
          "X-MYNA-CTIME-CLI": "1733400000111",
          "Last-Modified": "Fri, 06 Dec 2024 00:00:00 GMT",
        },
      };
    };

    const fileStat = await fs.stat("notes/hello world.md");
    assert.equal(fileStat.key, "notes/hello world.md");
    assert.equal(fileStat.size, 42);
    assert.equal(fileStat.etag, '"abc123"');
    assert.equal(fileStat.mtimeCli, 1733450000999);
    assert.equal(fileStat.ctimeCli, 1733400000111);
    assert.equal(
      fileStat.mtimeSvr,
      Date.parse("Fri, 06 Dec 2024 00:00:00 GMT")
    );
    assert.equal(fileStat.synthesizedFolder, false);

    const cachedFolder = await fs.mkdir("notes/sub", 12345, 12000);
    assert.equal(cachedFolder.key, "notes/sub/");
    assert.equal(cachedFolder.synthesizedFolder, true);
    assert.equal((await fs.stat("notes/sub/")).mtimeCli, 12345);

    const uncachedFolder = await fs.stat("other/");
    assert.equal(uncachedFolder.key, "other/");
    assert.equal(uncachedFolder.synthesizedFolder, true);
  });

  it("uploads small files via single PUT and updates parent folder cache", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    const payload = new TextEncoder().encode("hello myna").buffer;

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      assert.equal(req.method, "PUT");
      const url = new URL(req.url);
      assert.equal(url.pathname, "/v1/vaults/default/objects/content");
      assert.equal(url.searchParams.get("key"), "dir/note.md");
      assert.equal(req.headers?.["X-Myna-Mtime-Cli"], "1733450000123");
      assert.equal(req.headers?.["X-Myna-Ctime-Cli"], "1733400000456");
      assert.equal((req.body as ArrayBuffer).byteLength, payload.byteLength);
      return jsonResponse(200, {
        key: "dir/note.md",
        size: payload.byteLength,
        etag: '"small-etag"',
        mtimeCli: 1733450000123,
        ctimeCli: 1733400000456,
        mtimeSvr: 1733450001000,
      });
    };

    const res = await fs.writeFile(
      "dir/note.md",
      payload,
      1733450000123,
      1733400000456
    );
    assert.equal(res.key, "dir/note.md");
    assert.equal(res.etag, '"small-etag"');
    assert.equal(res.mtimeCli, 1733450000123);
    assert.equal(fs.synthFoldersCache["dir/"]?.synthesizedFolder, true);
  });

  it("uploads >5 MB files via chunked upload session and completes parts in order", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    const size = 11 * 1024 * 1024; // 3 parts: 5MB, 5MB, 1MB
    const payload = makeFilledBuffer(size, 7);
    const receivedParts = new Map<number, ArrayBuffer>();

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (
        req.method === "POST" &&
        url.pathname === "/v1/vaults/default/uploads"
      ) {
        const body = JSON.parse(req.body as string);
        assert.equal(body.key, "assets/large.bin");
        assert.equal(body.mtimeCli, 1733450000500);
        assert.equal(body.ctimeCli, 1733400000100);
        return jsonResponse(201, { uploadId: "upload-token-123" });
      }
      const partMatch = url.pathname.match(
        /^\/v1\/vaults\/default\/uploads\/upload-token-123\/parts\/(\d+)$/
      );
      if (req.method === "PUT" && partMatch) {
        const partNumber = Number.parseInt(partMatch[1], 10);
        const buf = req.body as ArrayBuffer;
        receivedParts.set(partNumber, buf);
        return jsonResponse(200, {
          partNumber,
          etag: `"part-etag-${partNumber}"`,
          size: buf.byteLength,
        });
      }
      if (
        req.method === "POST" &&
        url.pathname === "/v1/vaults/default/uploads/upload-token-123/complete"
      ) {
        const body = JSON.parse(req.body as string);
        assert.deepEqual(body.parts, [
          { partNumber: 1, etag: '"part-etag-1"' },
          { partNumber: 2, etag: '"part-etag-2"' },
          { partNumber: 3, etag: '"part-etag-3"' },
        ]);
        return jsonResponse(200, {
          key: "assets/large.bin",
          size,
          etag: '"final-etag"',
          mtimeCli: 1733450000500,
          ctimeCli: 1733400000100,
          mtimeSvr: 1733450002000,
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const res = await fs.writeFile(
      "assets/large.bin",
      payload,
      1733450000500,
      1733400000100
    );
    assert.equal(res.size, size);
    assert.equal(res.etag, '"final-etag"');
    assert.equal(receivedParts.size, 3);
    assert.equal(receivedParts.get(1)?.byteLength, 5 * 1024 * 1024);
    assert.equal(receivedParts.get(2)?.byteLength, 5 * 1024 * 1024);
    assert.equal(receivedParts.get(3)?.byteLength, 1 * 1024 * 1024);
  });

  it("aborts chunked upload via DELETE when a part upload fails", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    const payload = makeFilledBuffer(6 * 1024 * 1024); // 2 parts
    let abortCalled = false;

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (
        req.method === "POST" &&
        url.pathname === "/v1/vaults/default/uploads"
      ) {
        return jsonResponse(201, { uploadId: "abort-me" });
      }
      if (req.method === "PUT" && url.pathname.endsWith("/parts/1")) {
        return jsonResponse(200, { partNumber: 1, etag: '"p1"' });
      }
      if (req.method === "PUT" && url.pathname.endsWith("/parts/2")) {
        return jsonResponse(500, {
          code: "storage_error",
          message: "part 2 failed",
        });
      }
      if (
        req.method === "DELETE" &&
        url.pathname === "/v1/vaults/default/uploads/abort-me"
      ) {
        abortCalled = true;
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await assert.rejects(
      () => fs.writeFile("broken.bin", payload, 1000, 1000),
      /HTTP 500.*part 2 failed/
    );
    assert.equal(abortCalled, true);
  });

  it("returns empty ArrayBuffer without Range/GET for 0-byte readFile", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      assert.equal(req.method, "HEAD");
      return {
        status: 200,
        headers: {
          "Content-Length": "0",
          ETag: '"empty"',
        },
      };
    };

    const data = await fs.readFile("empty.md");
    assert.equal(data.byteLength, 0);
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].method, "HEAD");
  });

  it("downloads >16 MB files using <=8 MB Range slices and stitches bytes", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    const totalSize = 17 * 1024 * 1024; // 8MB + 8MB + 1MB
    const fullBuffer = makeFilledBuffer(totalSize, 13);
    const fullView = new Uint8Array(fullBuffer);

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (req.method === "HEAD") {
        return {
          status: 200,
          headers: {
            "Content-Length": String(totalSize),
            ETag: '"big-etag"',
          },
        };
      }
      if (req.method === "GET") {
        assert.equal(url.pathname, "/v1/vaults/default/objects/content");
        const rangeHeader = req.headers?.Range ?? "";
        const match = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(match, `Expected Range header, got ${rangeHeader}`);
        const start = Number.parseInt(match[1], 10);
        const end = Number.parseInt(match[2], 10);
        return {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          },
          arrayBuffer: fullBuffer.slice(start, end + 1),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const downloaded = await fs.readFile("video.bin");
    assert.equal(downloaded.byteLength, totalSize);
    assert.deepEqual(new Uint8Array(downloaded), fullView);

    const getReqs = recordedRequests.filter((r) => r.method === "GET");
    assert.equal(getReqs.length, 3);
    assert.equal(getReqs[0].headers.Range, "bytes=0-8388607");
    assert.equal(getReqs[1].headers.Range, "bytes=8388608-16777215");
    assert.equal(getReqs[2].headers.Range, "bytes=16777216-17825791");
  });

  it("deletes files via DELETE and folders from synthFoldersCache, and rejects rename", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    await fs.mkdir("temp/", 1000, 1000);
    assert.ok(fs.synthFoldersCache["temp/"]);

    await fs.rm("temp/");
    assert.equal(fs.synthFoldersCache["temp/"], undefined);
    assert.equal(recordedRequests.length, 0);

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      assert.equal(req.method, "DELETE");
      const url = new URL(req.url);
      assert.equal(url.pathname, "/v1/vaults/default/objects");
      assert.equal(url.searchParams.get("key"), "old.md");
      return { status: 204 };
    };

    await fs.rm("old.md");
    assert.equal(recordedRequests.length, 1);

    await assert.rejects(
      () => fs.rename("a.md", "b.md"),
      /rename not implemented for remote/
    );
  });

  it("surfaces 401/403 and 413 errors clearly", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());

    activeHandler = async () =>
      jsonResponse(401, { code: "unauthorized", message: "token revoked" });
    await assert.rejects(
      () => fs.getUserDisplayName(),
      /Authentication rejected \(401\).*token revoked/
    );

    activeHandler = async () =>
      jsonResponse(413, { code: "too_large", message: "maxFileMB exceeded" });
    await assert.rejects(
      () => fs.writeFile("huge.bin", new ArrayBuffer(10), 1000, 1000),
      /Payload too large \(413\).*maxFileMB exceeded/
    );
  });

  it("checkConnect runs /v1/me, vault init, and checkConnectCommonOps end-to-end", async () => {
    const fs = new FakeFsRemote(createRemoteConfig({ vaultId: "" }));
    const store = new Map<string, ArrayBuffer>();
    let vaultCreated = false;

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1/me") {
        return jsonResponse(200, { userId: "bob", maxFileMB: 50 });
      }
      if (req.method === "GET" && url.pathname === "/v1/vaults") {
        return jsonResponse(200, {
          vaults: vaultCreated ? [{ id: "default", createdAt: "now" }] : [],
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/vaults") {
        vaultCreated = true;
        return jsonResponse(201, { id: "default", createdAt: "now" });
      }
      if (
        req.method === "PUT" &&
        url.pathname === "/v1/vaults/default/objects/content"
      ) {
        const key = url.searchParams.get("key")!;
        const body = req.body as ArrayBuffer;
        store.set(key, body.slice(0));
        return jsonResponse(200, {
          key,
          size: body.byteLength,
          etag: '"ok"',
          mtimeCli: Number(req.headers?.["X-Myna-Mtime-Cli"] ?? 1000),
          ctimeCli: Number(req.headers?.["X-Myna-Ctime-Cli"] ?? 1000),
          mtimeSvr: Date.now(),
        });
      }
      if (
        req.method === "HEAD" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        const key = url.searchParams.get("key")!;
        const data = store.get(key);
        if (!data) {
          return { status: 404 };
        }
        return {
          status: 200,
          headers: { "Content-Length": String(data.byteLength), ETag: '"ok"' },
        };
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects/content"
      ) {
        const key = url.searchParams.get("key")!;
        const data = store.get(key);
        if (!data) {
          return { status: 404 };
        }
        return { status: 200, arrayBuffer: data.slice(0) };
      }
      if (
        req.method === "DELETE" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        const key = url.searchParams.get("key")!;
        store.delete(key);
        return { status: 204 };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const ok = await fs.checkConnect();
    assert.equal(ok, true);
    assert.equal(vaultCreated, true);
    assert.equal(store.size, 0);

    // Verify failure callback path
    let capturedErr: unknown;
    activeHandler = async () =>
      jsonResponse(403, { code: "forbidden", message: "denied" });
    const failOk = await fs.checkConnect((err: unknown) => {
      capturedErr = err;
    });
    assert.equal(failOk, false);
    assert.ok(capturedErr instanceof Error);
    assert.match(
      (capturedErr as Error).message,
      /Authentication rejected \(403\)/
    );
  });

  const createTestRemote = (randomVal = 0.5) => {
    const sleeps: number[] = [];
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      random: () => randomVal,
    });
    return { fs, sleeps };
  };

  it("retries thrown transient network errors up to 3 times and succeeds on recovery", async () => {
    const { fs, sleeps } = createTestRemote();

    let attempt = 0;
    activeHandler = async () => {
      attempt++;
      if (attempt === 1) {
        throw new Error("net::ERR_NETWORK_IO_SUSPENDED");
      }
      if (attempt === 2) {
        throw new Error("net::ERR_CONNECTION_CLOSED");
      }
      return jsonResponse(200, { vaults: [{ id: "default", createdAt: "t" }] });
    };

    const vaults = await fs.listVaults();
    assert.equal(vaults.length, 1);
    assert.equal(attempt, 3);
    assert.equal(sleeps.length, 2);
  });

  it("stops retrying after max 3 retries (4 total attempts) on persistent network error", async () => {
    const { fs, sleeps } = createTestRemote();

    let attempt = 0;
    activeHandler = async () => {
      attempt++;
      throw new Error("net::ERR_TIMED_OUT");
    };

    await assert.rejects(() => fs.listVaults(), /ERR_TIMED_OUT/);
    assert.equal(attempt, 4);
    assert.equal(sleeps.length, 3);
  });

  it("retries retryable HTTP statuses (408, 429, 500, 502, 503, 504) and succeeds", async () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      const { fs, sleeps } = createTestRemote();

      let attempt = 0;
      activeHandler = async () => {
        attempt++;
        if (attempt === 1) {
          return { status, text: `error ${status}` };
        }
        return jsonResponse(200, { vaults: [] });
      };

      const vaults = await fs.listVaults();
      assert.deepEqual(vaults, []);
      assert.equal(attempt, 2, `expected 2 attempts for status ${status}`);
      assert.equal(sleeps.length, 1, `expected 1 sleep for status ${status}`);
    }
  });

  it("never retries non-retryable HTTP statuses (400, 401, 403, 404, 413, 422)", async () => {
    for (const status of [400, 401, 403, 404, 413, 422]) {
      const { fs, sleeps } = createTestRemote();

      let attempt = 0;
      activeHandler = async () => {
        attempt++;
        return jsonResponse(status, {
          code: "err",
          message: `status ${status}`,
        });
      };

      await assert.rejects(() => fs.listVaults());
      assert.equal(
        attempt,
        1,
        `expected 1 attempt (0 retries) for status ${status}`
      );
      assert.equal(sleeps.length, 0, `expected 0 sleeps for status ${status}`);
    }
  });

  it("uses jittered exponential backoff across retries", async () => {
    const runWithRandom = async (randomVal: number): Promise<number[]> => {
      const { fs, sleeps } = createTestRemote(randomVal);
      activeHandler = async () => ({ status: 503, text: "unavailable" });
      await assert.rejects(() => fs.listVaults(), /HTTP 503/);
      return sleeps;
    };

    assert.deepEqual(await runWithRandom(0), [250, 500, 1000]);
    assert.deepEqual(await runWithRandom(1), [500, 1000, 2000]);
  });

  it("respects Retry-After seconds header on 429 and clamps to safe ceiling", async () => {
    const { fs, sleeps } = createTestRemote(1);

    let attempt = 0;
    activeHandler = async () => {
      attempt++;
      if (attempt === 1) {
        return { status: 429, headers: { "retry-after": "2" } };
      }
      if (attempt === 2) {
        return { status: 429, headers: { "Retry-After": "999" } };
      }
      if (attempt === 3) {
        return { status: 429, headers: { "Retry-After": "not-a-number" } };
      }
      return jsonResponse(200, { vaults: [] });
    };

    await fs.listVaults();
    assert.deepEqual(sleeps, [2000, 30000, 2000]);
  });

  it("preserves exact ArrayBuffer body bytes across PUT retries even if transport detaches the buffer", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    const payload = makeFilledBuffer(1024, 17);
    const expectedBytes = new Uint8Array(payload.slice(0));
    const seenAttempts: Uint8Array[] = [];

    let attempt = 0;
    activeHandler = async (req) => {
      attempt++;
      const buf = req.body as ArrayBuffer;
      seenAttempts.push(new Uint8Array(buf.slice(0)));
      // Simulate a transport that transfers/detaches the ArrayBuffer it receives.
      structuredClone(buf, { transfer: [buf] });
      if (attempt < 3) {
        return { status: 502, text: "bad gateway" };
      }
      return jsonResponse(200, {
        key: "retry-put.bin",
        size: expectedBytes.byteLength,
        etag: '"ok"',
      });
    };

    const entity = await fs.writeFile("retry-put.bin", payload, 1000, 1000);
    assert.equal(attempt, 3);
    assert.equal(entity.size, 1024);
    assert.equal(seenAttempts.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(seenAttempts[i].byteLength, 1024);
      assert.deepEqual(seenAttempts[i], expectedBytes);
    }
  });

  it("retries failed chunked upload part individually without re-creating upload or duplicating parts", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    const payload = makeFilledBuffer(6 * 1024 * 1024, 5); // 2 parts
    let initCount = 0;
    let part1Count = 0;
    let part2Count = 0;
    let completeParts: Array<{ partNumber: number; etag: string }> = [];

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (
        req.method === "POST" &&
        url.pathname === "/v1/vaults/default/uploads"
      ) {
        initCount++;
        return jsonResponse(201, { uploadId: "u-retry" });
      }
      if (
        req.method === "PUT" &&
        url.pathname === "/v1/vaults/default/uploads/u-retry/parts/1"
      ) {
        part1Count++;
        return jsonResponse(200, { partNumber: 1, etag: '"e1"' });
      }
      if (
        req.method === "PUT" &&
        url.pathname === "/v1/vaults/default/uploads/u-retry/parts/2"
      ) {
        part2Count++;
        if (part2Count === 1) {
          throw new Error("net::ERR_INCOMPLETE_CHUNKED_ENCODING");
        }
        return jsonResponse(200, { partNumber: 2, etag: '"e2"' });
      }
      if (
        req.method === "POST" &&
        url.pathname === "/v1/vaults/default/uploads/u-retry/complete"
      ) {
        const body = JSON.parse(req.body as string) as {
          parts: Array<{ partNumber: number; etag: string }>;
        };
        completeParts = body.parts;
        return jsonResponse(200, {
          key: "chunked-retry.bin",
          size: payload.byteLength,
          etag: '"final"',
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const entity = await fs.writeFile("chunked-retry.bin", payload, 1000, 1000);
    assert.equal(entity.size, payload.byteLength);
    assert.equal(initCount, 1);
    assert.equal(part1Count, 1);
    assert.equal(part2Count, 2);
    assert.deepEqual(completeParts, [
      { partNumber: 1, etag: '"e1"' },
      { partNumber: 2, etag: '"e2"' },
    ]);
  });

  it("retries individual Range download chunk without restarting the whole file", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    const totalSize = 17 * 1024 * 1024;
    const expected = makeFilledBuffer(totalSize, 9);
    const rangeCounts = new Map<string, number>();
    let headCount = 0;

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      if (req.method === "HEAD") {
        headCount++;
        return {
          status: 200,
          headers: { "Content-Length": String(totalSize) },
        };
      }
      if (req.method === "GET") {
        const range = req.headers?.Range ?? "";
        const count = (rangeCounts.get(range) ?? 0) + 1;
        rangeCounts.set(range, count);
        if (range === "bytes=8388608-16777215" && count === 1) {
          throw new Error("Failed to fetch");
        }
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match, `unexpected Range header: ${range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        return {
          status: 206,
          arrayBuffer: expected.slice(start, end + 1),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const actual = await fs.readFile("large-retry.bin");
    assert.equal(headCount, 1);
    assert.equal(rangeCounts.get("bytes=0-8388607"), 1);
    assert.equal(rangeCounts.get("bytes=8388608-16777215"), 2);
    assert.equal(rangeCounts.get("bytes=16777216-17825791"), 1);
    assert.equal(actual.byteLength, totalSize);
    assert.deepEqual(new Uint8Array(actual), new Uint8Array(expected));
  });

  it("caches and exposes maxFileMB and maxFileBytes (1024*1024) from /v1/me via getServerLimits and fetchServerLimits", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });

    // Before fetching /v1/me, limits are unknown
    assert.deepEqual(fs.getServerLimits(), {
      maxFileMB: undefined,
      maxFileBytes: undefined,
    });

    let meCalls = 0;
    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/me")) {
        meCalls++;
        return jsonResponse(200, { userId: "alice", maxFileMB: 5 });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const limits = await fs.fetchServerLimits();
    assert.equal(meCalls, 1);
    assert.deepEqual(limits, {
      maxFileMB: 5,
      maxFileBytes: 5 * 1024 * 1024,
    });
    assert.deepEqual(fs.getServerLimits(), {
      maxFileMB: 5,
      maxFileBytes: 5 * 1024 * 1024,
    });

    // Subsequent fetchServerLimits() uses cached value without extra /v1/me call
    const cached = await fs.fetchServerLimits();
    assert.equal(meCalls, 1);
    assert.equal(cached.maxFileBytes, 5 * 1024 * 1024);

    // maxFileMB: 0 means unbounded (maxFileBytes: undefined)
    const fsUnbounded = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    activeHandler = async (req) => {
      if (req.method === "GET" && req.url.endsWith("/v1/me")) {
        return jsonResponse(200, { userId: "bob", maxFileMB: 0 });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };
    const unbounded = await fsUnbounded.fetchServerLimits();
    assert.deepEqual(unbounded, {
      maxFileMB: 0,
      maxFileBytes: undefined,
    });
  });

  it("skips HEAD in readFile() for <=16 MB and 0-byte objects cached by walk()", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    const noteBytes = new TextEncoder().encode("hello myna-sync");

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        return jsonResponse(200, {
          objects: [
            {
              key: "note.md",
              size: noteBytes.byteLength,
              etag: '"note-etag"',
              mtimeCli: 1000,
              ctimeCli: 1000,
              mtimeSvr: 1000,
            },
            {
              key: "empty.md",
              size: 0,
              etag: '"empty-etag"',
              mtimeCli: 1000,
              ctimeCli: 1000,
              mtimeSvr: 1000,
            },
          ],
          truncated: false,
        });
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects/content"
      ) {
        assert.equal(url.searchParams.get("key"), "note.md");
        return {
          status: 200,
          arrayBuffer: noteBytes.buffer.slice(
            noteBytes.byteOffset,
            noteBytes.byteOffset + noteBytes.byteLength
          ),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await fs.walk();
    recordedRequests.length = 0;

    const note = await fs.readFile("note.md");
    assert.deepEqual(new Uint8Array(note), noteBytes);
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].method, "GET");

    recordedRequests.length = 0;
    const empty = await fs.readFile("empty.md");
    assert.equal(empty.byteLength, 0);
    assert.equal(recordedRequests.length, 0);
  });

  it("still issues HEAD in readFile() for >16 MB cached objects and uncached keys", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    const largeSize = 17 * 1024 * 1024;
    const largeBuffer = makeFilledBuffer(largeSize, 7);
    const uncachedBytes = new TextEncoder().encode("uncached");

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      const key = url.searchParams.get("key");
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        return jsonResponse(200, {
          objects: [
            {
              key: "large.bin",
              size: largeSize,
              etag: '"large-etag"',
              mtimeCli: 1000,
              ctimeCli: 1000,
              mtimeSvr: 1000,
            },
          ],
          truncated: false,
        });
      }
      if (
        req.method === "HEAD" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        if (key === "large.bin") {
          return {
            status: 200,
            headers: {
              "Content-Length": String(largeSize),
              ETag: '"large-etag"',
            },
          };
        }
        if (key === "uncached.md") {
          return {
            status: 200,
            headers: {
              "Content-Length": String(uncachedBytes.byteLength),
              ETag: '"uncached-etag"',
            },
          };
        }
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects/content"
      ) {
        if (key === "large.bin") {
          const match = (req.headers?.Range ?? "").match(/^bytes=(\d+)-(\d+)$/);
          assert.ok(match, "Expected Range header for >16 MB file");
          const start = Number.parseInt(match[1], 10);
          const end = Number.parseInt(match[2], 10);
          return {
            status: 206,
            arrayBuffer: largeBuffer.slice(start, end + 1),
          };
        }
        if (key === "uncached.md") {
          return {
            status: 200,
            arrayBuffer: uncachedBytes.buffer.slice(
              uncachedBytes.byteOffset,
              uncachedBytes.byteOffset + uncachedBytes.byteLength
            ),
          };
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await fs.walk();
    recordedRequests.length = 0;

    const largeActual = await fs.readFile("large.bin");
    assert.equal(largeActual.byteLength, largeSize);
    assert.equal(recordedRequests.filter((r) => r.method === "HEAD").length, 1);
    assert.equal(recordedRequests.filter((r) => r.method === "GET").length, 3);

    recordedRequests.length = 0;
    const uncachedActual = await fs.readFile("uncached.md");
    assert.deepEqual(new Uint8Array(uncachedActual), uncachedBytes);
    assert.deepEqual(
      recordedRequests.map((r) => r.method),
      ["HEAD", "GET"]
    );
  });

  it("matches encrypted keyEnc and remote encrypted byte size in FakeFsEncrypt walk()->readFile()", async () => {
    const origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { crypto: globalThis.crypto };
    try {
      const { FakeFsEncrypt } =
        require("../src/fsEncrypt") as typeof import("../src/fsEncrypt");
      const store = new Map<string, ArrayBuffer>();

      activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
        const url = new URL(req.url);
        if (
          req.method === "GET" &&
          url.pathname === "/v1/vaults/default/objects"
        ) {
          const objects = Array.from(store.entries()).map(([key, buf]) => ({
            key,
            size: buf.byteLength,
            etag: '"enc-etag"',
            mtimeCli: 1000,
            ctimeCli: 1000,
            mtimeSvr: 1000,
          }));
          return jsonResponse(200, { objects, truncated: false });
        }
        if (
          req.method === "PUT" &&
          url.pathname === "/v1/vaults/default/objects/content"
        ) {
          const key = url.searchParams.get("key")!;
          const body = req.body as ArrayBuffer;
          store.set(key, body.slice(0));
          return jsonResponse(200, {
            key,
            size: body.byteLength,
            etag: '"enc-etag"',
            mtimeCli: 1000,
            ctimeCli: 1000,
            mtimeSvr: 1000,
          });
        }
        if (
          req.method === "GET" &&
          url.pathname === "/v1/vaults/default/objects/content"
        ) {
          const key = url.searchParams.get("key")!;
          const data = store.get(key);
          if (!data) {
            return { status: 404 };
          }
          return { status: 200, arrayBuffer: data.slice(0) };
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
      };

      const plaintext = new TextEncoder().encode("confidential encrypted note");
      const writerRemote = new FakeFsRemote(createRemoteConfig());
      const writerEncrypt = new FakeFsEncrypt(
        writerRemote,
        "test-password",
        "openssl-base64"
      );
      await writerEncrypt.walk();
      await writerEncrypt.writeFile(
        "secret.md",
        plaintext.buffer.slice(
          plaintext.byteOffset,
          plaintext.byteOffset + plaintext.byteLength
        ),
        1000,
        1000
      );

      const readerRemote = new FakeFsRemote(createRemoteConfig());
      const readerEncrypt = new FakeFsEncrypt(
        readerRemote,
        "test-password",
        "openssl-base64"
      );
      const walked = await readerEncrypt.walk();
      const walkedEntity = walked.find((e) => e.key === "secret.md");
      assert.ok(walkedEntity);
      assert.ok(walkedEntity.sizeEnc! > plaintext.byteLength);

      recordedRequests.length = 0;
      const decrypted = await readerEncrypt.readFile("secret.md");
      assert.deepEqual(new Uint8Array(decrypted), plaintext);
      assert.deepEqual(
        recordedRequests.map((r) => r.method),
        ["GET"]
      );
      const getUrl = new URL(recordedRequests[0].url);
      assert.equal(getUrl.searchParams.get("key"), walkedEntity.keyEnc);
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  it("returns full current body when file grows after walk() and clears stale entries on next walk()", async () => {
    const fs = new FakeFsRemote(createRemoteConfig());
    let walkCount = 0;
    let currentGrowingBody = new TextEncoder().encode("hello");
    const removedBody = new TextEncoder().encode("gone");

    activeHandler = async (req): Promise<Partial<RequestUrlResponse>> => {
      const url = new URL(req.url);
      const key = url.searchParams.get("key");
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        walkCount++;
        if (walkCount === 1) {
          return jsonResponse(200, {
            objects: [
              {
                key: "growing.md",
                size: 5,
                etag: '"v1"',
                mtimeCli: 1000,
                ctimeCli: 1000,
                mtimeSvr: 1000,
              },
              {
                key: "removed-next-walk.md",
                size: 4,
                etag: '"r1"',
                mtimeCli: 1000,
                ctimeCli: 1000,
                mtimeSvr: 1000,
              },
            ],
            truncated: false,
          });
        }
        return jsonResponse(200, {
          objects: [
            {
              key: "growing.md",
              size: currentGrowingBody.byteLength,
              etag: '"v2"',
              mtimeCli: 2000,
              ctimeCli: 1000,
              mtimeSvr: 2000,
            },
          ],
          truncated: false,
        });
      }
      if (
        req.method === "HEAD" &&
        url.pathname === "/v1/vaults/default/objects"
      ) {
        if (key === "removed-next-walk.md") {
          return {
            status: 200,
            headers: {
              "Content-Length": String(removedBody.byteLength),
              ETag: '"r1"',
            },
          };
        }
      }
      if (
        req.method === "GET" &&
        url.pathname === "/v1/vaults/default/objects/content"
      ) {
        if (key === "growing.md") {
          return {
            status: 200,
            arrayBuffer: currentGrowingBody.buffer.slice(
              currentGrowingBody.byteOffset,
              currentGrowingBody.byteOffset + currentGrowingBody.byteLength
            ),
          };
        }
        if (key === "removed-next-walk.md") {
          return {
            status: 200,
            arrayBuffer: removedBody.buffer.slice(
              removedBody.byteOffset,
              removedBody.byteOffset + removedBody.byteLength
            ),
          };
        }
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await fs.walk();
    // Simulate file growing on server after walk()
    currentGrowingBody = new TextEncoder().encode("hello world!!!!");
    recordedRequests.length = 0;

    const grown = await fs.readFile("growing.md");
    assert.deepEqual(new Uint8Array(grown), currentGrowingBody);
    assert.deepEqual(
      recordedRequests.map((r) => r.method),
      ["GET"]
    );

    // Second walk() should clear removed-next-walk.md from walkSizeCache
    await fs.walk();
    recordedRequests.length = 0;
    const removed = await fs.readFile("removed-next-walk.md");
    assert.deepEqual(new Uint8Array(removed), removedBody);
    assert.deepEqual(
      recordedRequests.map((r) => r.method),
      ["HEAD", "GET"]
    );
  });

  it("getProfileAndVaults fetches /v1/me and /v1/vaults together", async () => {
    const fs = new FakeFsRemote(createRemoteConfig(), {
      sleep: async () => {},
    });
    activeHandler = async (req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/v1/me") {
        return jsonResponse(200, { userId: "alice", maxFileMB: 10 });
      }
      if (req.method === "GET" && url.pathname === "/v1/vaults") {
        return jsonResponse(200, {
          vaults: [
            { id: "default", createdAt: "2026-01-01T00:00:00Z" },
            { id: "work", createdAt: "2026-01-02T00:00:00Z" },
          ],
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const profile = await fs.getProfileAndVaults();
    assert.equal(profile.userId, "alice");
    assert.equal(profile.maxFileMB, 10);
    assert.equal(profile.vaults.length, 2);
    assert.deepEqual(
      profile.vaults.map((v) => v.id),
      ["default", "work"]
    );
  });

  it("classifyConnectionError returns actionable hints for TLS, 401/403, 502/504, and 413", () => {
    assert.match(
      classifyConnectionError(
        new Error("DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate")
      ),
      /TLS\/certificate trust error/i
    );
    assert.match(
      classifyConnectionError(
        new Error("Authentication rejected (401): invalid token")
      ),
      /Authentication failed \(401\/403\)/i
    );
    assert.match(
      classifyConnectionError(
        new Error("Remote request failed with HTTP 502: bad gateway")
      ),
      /Reverse-proxy error \(502\/504\)/i
    );
    assert.match(
      classifyConnectionError(
        new Error("Payload too large (413): limit exceeded")
      ),
      /Payload too large \(413\)/i
    );
  });
});
