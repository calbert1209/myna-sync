import crypto, { webcrypto } from "node:crypto";
import { expect } from "@wdio/globals";
import {
  encryptArrayBuffer,
  encryptStringToBase64url,
} from "../../src/encryptOpenSSL";
import {
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  listRemoteObjects,
  listVaultMarkdownFilesOnDisk,
  readVaultFile,
  removeTempVault,
  switchToVault,
  triggerSyncAndWait,
} from "../helpers/vaultSetup";

function uniqueVaultId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function putRemoteObject(
  endpointUrl: string,
  token: string,
  vaultId: string,
  key: string,
  body: Uint8Array | ArrayBuffer,
  mtimeMs = Date.now()
): Promise<void> {
  const res = await fetch(
    `${endpointUrl}/v1/vaults/${encodeURIComponent(vaultId)}/objects/content?key=${encodeURIComponent(key)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "X-Myna-Mtime-Cli": String(mtimeMs),
        "X-Myna-Ctime-Cli": String(mtimeMs),
      },
      body: body instanceof ArrayBuffer ? body : body.slice().buffer,
    }
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Failed to PUT remote object "${key}": ${res.status} ${text}`
    );
  }
}

async function encryptWithPassphrase(
  plaintextKey: string,
  plaintextBody: string,
  password: string
): Promise<{ keyEnc: string; bodyEnc: ArrayBuffer }> {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  if (!prevWindow) {
    g.window = { crypto: webcrypto };
  }
  try {
    const keyEnc = await encryptStringToBase64url(plaintextKey, password);
    const bodyBuf = new TextEncoder().encode(plaintextBody)
      .buffer as ArrayBuffer;
    const bodyEnc = await encryptArrayBuffer(bodyBuf, password);
    return { keyEnc, bodyEnc };
  } finally {
    if (!prevWindow) {
      delete g.window;
    }
  }
}

describe("Issue #31: Cross-Platform Filename Resilience (Per-File Skip & Report)", () => {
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

  it("Case 1 & Case 2: Skips colliding case-folded paths, syncs healthy sibling, reports Notice, and never deletes skipped files on subsequent syncs", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("pathcompat-plain");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vault = trackVault(createTempVault("pathcompat-plain"));
    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token,
      vaultId,
    });

    const mtime = Date.now();
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      "Folder/Note.md",
      new TextEncoder().encode("Upper Note"),
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      "folder/note.md",
      new TextEncoder().encode("Lower Note"),
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      "Healthy.md",
      new TextEncoder().encode("Healthy content"),
      mtime
    );

    const seeded = await listRemoteObjects(endpointUrl, token, vaultId);
    if (seeded.length < 3) {
      // STORAGE_BACKEND=local on macOS APFS folds unencrypted keys differing only by case
      // into a single file on the server's local disk; Case 3 covers E2EE + second-sync
      // non-deletion against the real server on macOS.
      console.info(
        `Skipping unencrypted Case 1/2: server local backend folded colliding keys (${seeded.map((o) => o.key).join(", ")})`
      );
      return;
    }

    // Case 1: First sync
    const sync1 = await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vault)).toEqual(["Healthy.md"]);
    expect(readVaultFile(vault, "Healthy.md")).toBe("Healthy content");

    if (process.platform === "linux") {
      // Linux is case-sensitive, so findCaseCollisions intentionally allows both paths.
      expect(readVaultFile(vault, "Folder/Note.md")).toBe("Upper Note");
      expect(readVaultFile(vault, "folder/note.md")).toBe("Lower Note");
      expect(
        sync1.notices.some((msg) => msg.includes("incompatible remote file(s)"))
      ).toBe(false);
      return;
    }

    const skipNotice1 = sync1.notices.find((msg) =>
      msg.includes("incompatible remote file(s)")
    );
    if (!skipNotice1) {
      throw new Error(
        `Expected incompatible path Notice in sync1, got: ${JSON.stringify(sync1.notices)}`
      );
    }
    expect(skipNotice1).toContain("Folder/Note.md");
    expect(skipNotice1).toContain("folder/note.md");
    expect(skipNotice1).toContain("Rename them on the originating device");

    const remoteAfter1 = await listRemoteObjects(endpointUrl, token, vaultId);
    const remoteKeys1 = remoteAfter1.map((o) => o.key).sort();
    expect(remoteKeys1).toEqual([
      "Folder/Note.md",
      "Healthy.md",
      "folder/note.md",
    ]);

    // Case 2: Second sync must NOT treat skipped files as locally deleted
    const sync2 = await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vault)).toEqual(["Healthy.md"]);

    const skipNotice2 = sync2.notices.find((msg) =>
      msg.includes("incompatible remote file(s)")
    );
    expect(skipNotice2).toBeDefined();

    const remoteAfter2 = await listRemoteObjects(endpointUrl, token, vaultId);
    const remoteKeys2 = remoteAfter2.map((o) => o.key).sort();
    expect(remoteKeys2).toEqual([
      "Folder/Note.md",
      "Healthy.md",
      "folder/note.md",
    ]);
  });

  it("Case 3: Detects colliding E2EE paths after decrypting keyEnc -> plaintext key", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("pathcompat-e2ee");
    const password = "e2ee-pathcompat-test-passphrase";
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const encFolderUpper = await encryptWithPassphrase("Folder/", "", password);
    const encFolderLower = await encryptWithPassphrase("folder/", "", password);
    const encUpper = await encryptWithPassphrase(
      "Folder/Secret.md",
      "Secret Upper",
      password
    );
    const encLower = await encryptWithPassphrase(
      "folder/secret.md",
      "Secret Lower",
      password
    );
    const encValid = await encryptWithPassphrase(
      "ValidSecret.md",
      "Valid Secret Content",
      password
    );

    const mtime = Date.now();
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      encFolderUpper.keyEnc,
      new Uint8Array(0),
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      encFolderLower.keyEnc,
      new Uint8Array(0),
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      encUpper.keyEnc,
      encUpper.bodyEnc,
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      encLower.keyEnc,
      encLower.bodyEnc,
      mtime
    );
    await putRemoteObject(
      endpointUrl,
      token,
      vaultId,
      encValid.keyEnc,
      encValid.bodyEnc,
      mtime
    );

    const vaultB = trackVault(createTempVault("pathcompat-e2ee"));
    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, {
      endpointUrl,
      token,
      vaultId,
      password,
    });

    const syncRes = await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vaultB)).toEqual(["ValidSecret.md"]);
    expect(readVaultFile(vaultB, "ValidSecret.md")).toBe(
      "Valid Secret Content"
    );

    if (process.platform === "linux") {
      // Linux is case-sensitive, so findCaseCollisions intentionally allows both E2EE paths.
      expect(readVaultFile(vaultB, "Folder/Secret.md")).toBe("Secret Upper");
      expect(readVaultFile(vaultB, "folder/secret.md")).toBe("Secret Lower");
      expect(
        syncRes.notices.some((msg) =>
          msg.includes("incompatible remote file(s)")
        )
      ).toBe(false);
      return;
    }

    const skipNotice = syncRes.notices.find((msg) =>
      msg.includes("incompatible remote file(s)")
    );
    expect(skipNotice).toBeDefined();
    expect(skipNotice).toContain("Folder/Secret.md");
    expect(skipNotice).toContain("folder/secret.md");
    expect(skipNotice).toContain("Rename them on the originating device");

    const remoteAfter = await listRemoteObjects(endpointUrl, token, vaultId);
    const remoteKeys = remoteAfter.map((o) => o.key).sort();
    expect(remoteKeys).toEqual(
      [
        encFolderUpper.keyEnc,
        encFolderLower.keyEnc,
        encUpper.keyEnc,
        encLower.keyEnc,
        encValid.keyEnc,
      ].sort()
    );

    // Case 2 (E2EE): Second sync must NOT treat skipped files as locally deleted
    const secondSyncRes = await triggerSyncAndWait();
    expect(listVaultMarkdownFilesOnDisk(vaultB)).toEqual(["ValidSecret.md"]);
    const secondSkipNotice = secondSyncRes.notices.find((msg) =>
      msg.includes("incompatible remote file(s)")
    );
    expect(secondSkipNotice).toBeDefined();

    const remoteAfterSecond = await listRemoteObjects(
      endpointUrl,
      token,
      vaultId
    );
    expect(remoteAfterSecond.map((o) => o.key).sort()).toEqual(remoteKeys);
  });
});
