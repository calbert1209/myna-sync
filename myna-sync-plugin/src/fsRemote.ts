import * as mime from "mime-types";
import {
  type RequestUrlParam,
  type RequestUrlResponse,
  requestUrl,
} from "obsidian";
import PQueue from "p-queue";
import {
  DEFAULT_CONTENT_TYPE,
  type Entity,
  type RemoteConfig,
} from "./baseTypes";
import { FakeFs } from "./fsAll";
import { getFolderLevels } from "./misc";

const CHUNK_UPLOAD_THRESHOLD = 5 * 1024 * 1024;
const UPLOAD_CHUNK_SIZE = 5 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 4;

const LARGE_DOWNLOAD_THRESHOLD = 16 * 1024 * 1024;
const DOWNLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8000;
const RETRY_AFTER_MAX_MS = 30_000;

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface FakeFsRemoteOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const TRANSIENT_ERROR_PATTERNS = [
  "ERR_NETWORK_IO_SUSPENDED",
  "ERR_CONNECTION_CLOSED",
  "ERR_INCOMPLETE_CHUNKED_ENCODING",
  "ERR_TIMED_OUT",
  "ERR_CONNECTION_RESET",
  "ERR_NETWORK_CHANGED",
  "Failed to fetch",
  "ECONNRESET",
  "ETIMEDOUT",
];

function isRetryableNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => msg.includes(pattern));
}

function parseRetryAfterMs(
  headers: Record<string, string> | undefined
): number | undefined {
  const raw = getHeader(headers, "Retry-After");
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  return Math.min(RETRY_AFTER_MAX_MS, Math.round(seconds * 1000));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface VaultStateInfo {
  notModified: boolean;
  vaultId: string;
  revision?: number;
  etag?: string;
  updatedAt?: string;
}

export interface VaultInfo {
  id: string;
  createdAt: string;
}

export interface VaultStats {
  id: string;
  objectCount: number;
  totalBytes: number;
  lastModified: string;
}

export interface RemoteVersionInfo {
  versionId: string;
  key: string;
  size: number;
  etag?: string;
  createdAt: string;
  mtimeCli?: number;
  ctimeCli?: number;
}

export interface RemoteTrashItem {
  trashId: string;
  key: string;
  size: number;
  etag?: string;
  deletedAt: string;
  mtimeCli?: number;
  ctimeCli?: number;
}

export interface ProfileAndVaults {
  userId: string;
  maxFileMB?: number;
  vaults: VaultInfo[];
}

export function classifyConnectionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();

  if (
    lower.includes("cert") ||
    lower.includes("self-signed") ||
    lower.includes("self signed") ||
    lower.includes("unable to verify") ||
    lower.includes("ssl") ||
    lower.includes("tls") ||
    lower.includes("err_tls") ||
    lower.includes("depth_zero_self_signed")
  ) {
    return `TLS/certificate trust error: ${raw}. If using a self-signed CA (especially on iOS), install and trust the root certificate on this device.`;
  }

  if (
    lower.includes("authentication rejected") ||
    /\b401\b/.test(lower) ||
    /\b403\b/.test(lower)
  ) {
    return `Authentication failed (401/403): invalid, expired, or revoked access token. Check or regenerate your token.`;
  }

  if (/\b502\b/.test(lower) || /\b504\b/.test(lower)) {
    return `Reverse-proxy error (502/504): check that your proxy and myna-sync-server are running and reachable.`;
  }

  if (/\b413\b/.test(lower) || lower.includes("payload too large")) {
    return `Payload too large (413): check your reverse-proxy upload size limit (e.g. client_max_body_size).`;
  }

  if (
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("err_name_not_resolved") ||
    lower.includes("failed to fetch")
  ) {
    return `Server unreachable: check the endpoint URL and network connection (${raw}).`;
  }

  return raw;
}

interface MeResponse {
  userId: string;
  maxFileMB?: number;
}

interface ListVaultsResponse {
  vaults: VaultInfo[];
}

interface ServerObjectEntity {
  key: string;
  size: number;
  etag?: string;
  mtimeCli?: number;
  ctimeCli?: number;
  mtimeSvr?: number;
}

interface ListObjectsResponse {
  objects: ServerObjectEntity[];
  nextCursor?: string;
  truncated?: boolean;
}

interface CreateUploadResponse {
  uploadId: string;
}

interface PartInfo {
  partNumber: number;
  etag: string;
  size?: number;
}

interface ServerErrorResponse {
  code?: string;
  message?: string;
}

export function getHeader(
  headers: Record<string, string> | undefined,
  name: string
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return val;
    }
  }
  return undefined;
}

function parseJsonResponse<T>(rsp: RequestUrlResponse): T {
  if (rsp.text !== undefined && rsp.text.trim() !== "") {
    return JSON.parse(rsp.text) as T;
  }
  if (rsp.json !== undefined) {
    return rsp.json as T;
  }
  if (rsp.arrayBuffer && rsp.arrayBuffer.byteLength > 0) {
    const decoded = new TextDecoder().decode(rsp.arrayBuffer);
    if (decoded.trim() !== "") {
      return JSON.parse(decoded) as T;
    }
  }
  return {} as T;
}

function extractErrorDetail(rsp: RequestUrlResponse): string {
  try {
    const errObj = parseJsonResponse<ServerErrorResponse>(rsp);
    if (errObj && typeof errObj.message === "string" && errObj.message !== "") {
      return errObj.code ? `${errObj.code}: ${errObj.message}` : errObj.message;
    }
  } catch {
    // Fallback to plain text if response body is not JSON.
  }
  if (rsp.text && rsp.text.trim() !== "") {
    return rsp.text.trim().slice(0, 300);
  }
  return "";
}

function buildHttpError(rsp: RequestUrlResponse, path: string): Error {
  const detail = extractErrorDetail(rsp);
  if (rsp.status === 401 || rsp.status === 403) {
    return new Error(
      `Authentication rejected (${rsp.status}): ${
        detail || "check your access token"
      }`
    );
  }
  if (rsp.status === 404) {
    return new Error(`Remote resource not found (404): ${detail || path}`);
  }
  if (rsp.status === 413) {
    return new Error(
      `Payload too large (413): ${detail || "file exceeds server upload limit"}`
    );
  }
  return new Error(
    `Remote request failed with HTTP ${rsp.status}: ${detail || path}`
  );
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseOptionalTimestamp(raw: string | undefined): number | undefined {
  const parsed = parseOptionalInt(raw);
  if (parsed === undefined || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function fromServerObjectToEntity(
  obj: ServerObjectEntity,
  fallbackKey?: string
): Entity {
  const key = obj.key ?? fallbackKey ?? "";
  const size = obj.size ?? 0;
  return {
    key,
    keyRaw: key,
    size,
    sizeRaw: size,
    etag: obj.etag,
    mtimeCli: obj.mtimeCli,
    ctimeCli: obj.ctimeCli,
    mtimeSvr: obj.mtimeSvr,
    synthesizedFolder: false,
  };
}

export const MEBIBYTE = 1024 * 1024;

export interface ServerLimits {
  maxFileMB: number | undefined;
  maxFileBytes: number | undefined;
}

export class FakeFsRemote extends FakeFs {
  readonly config: RemoteConfig;
  readonly endpointUrl: string;
  readonly kind = "myna";
  synthFoldersCache: Record<string, Entity>;

  private readonly configuredVaultId: string;
  private activeVaultId: string;
  private cachedUserId?: string;
  private cachedMaxFileMB?: number;
  private walkSizeCache = new Map<string, number>();
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(config: RemoteConfig, options: FakeFsRemoteOptions = {}) {
    super();
    this.config = config;
    this.endpointUrl = (config.endpointUrl ?? "").trim().replace(/\/+$/, "");
    this.configuredVaultId = (config.vaultId ?? "").trim();
    this.activeVaultId = this.configuredVaultId || "default";
    this.synthFoldersCache = {};
    this.sleepFn = options.sleep ?? defaultSleep;
    this.randomFn = options.random ?? Math.random;
  }

  get vaultId(): string {
    return this.activeVaultId;
  }

  private async doRequest(
    path: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | ArrayBuffer;
      contentType?: string;
      allowedStatuses?: number[];
    } = {}
  ): Promise<RequestUrlResponse> {
    if (!this.endpointUrl) {
      throw new Error("Remote endpoint URL is not configured");
    }

    const url = `${this.endpointUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.authToken ?? ""}`,
      ...options.headers,
    };

    for (let attempt = 0; ; attempt++) {
      const param: RequestUrlParam = {
        url,
        method: options.method ?? "GET",
        headers,
        body:
          options.body instanceof ArrayBuffer
            ? options.body.slice(0)
            : options.body,
        contentType: options.contentType,
        throw: false,
      };
      try {
        const rsp = await requestUrl(param);
        const allowed = options.allowedStatuses;
        const isOk =
          (rsp.status >= 200 && rsp.status < 300) ||
          Boolean(allowed?.includes(rsp.status));

        if (!isOk) {
          if (
            attempt < MAX_RETRIES &&
            RETRYABLE_HTTP_STATUSES.has(rsp.status)
          ) {
            const retryAfterMs =
              rsp.status === 429 ? parseRetryAfterMs(rsp.headers) : undefined;
            await this.sleepFn(retryAfterMs ?? this.computeBackoffMs(attempt));
            continue;
          }
          throw buildHttpError(rsp, path);
        }
        return rsp;
      } catch (err) {
        if (attempt >= MAX_RETRIES || !isRetryableNetworkError(err)) {
          throw err;
        }
        await this.sleepFn(this.computeBackoffMs(attempt));
      }
    }
  }

  private computeBackoffMs(attempt: number): number {
    const expDelay = Math.min(
      RETRY_MAX_DELAY_MS,
      RETRY_BASE_DELAY_MS * 2 ** attempt
    );
    return Math.round(expDelay * (0.5 + this.randomFn() * 0.5));
  }

  private async fetchMe(): Promise<MeResponse> {
    const rsp = await this.doRequest("/v1/me", { method: "GET" });
    const data = parseJsonResponse<MeResponse>(rsp);
    if (!data.userId) {
      throw new Error("Server /v1/me response did not include userId");
    }
    this.cachedUserId = data.userId;
    if (
      typeof data.maxFileMB === "number" &&
      Number.isFinite(data.maxFileMB) &&
      data.maxFileMB >= 0
    ) {
      this.cachedMaxFileMB = data.maxFileMB;
    }
    return data;
  }

  getServerLimits(): ServerLimits {
    const maxFileMB = this.cachedMaxFileMB;
    const maxFileBytes =
      maxFileMB !== undefined && maxFileMB > 0
        ? maxFileMB * MEBIBYTE
        : undefined;
    return { maxFileMB, maxFileBytes };
  }

  async fetchServerLimits(): Promise<ServerLimits> {
    if (this.cachedMaxFileMB === undefined) {
      await this.fetchMe();
    }
    return this.getServerLimits();
  }

  async listVaults(): Promise<VaultInfo[]> {
    const rsp = await this.doRequest("/v1/vaults", { method: "GET" });
    const data = parseJsonResponse<ListVaultsResponse>(rsp);
    return data.vaults ?? [];
  }

  /**
   * Fetch authenticated user profile/limits and remote vault list together.
   */
  async getProfileAndVaults(): Promise<ProfileAndVaults> {
    const [me, vaults] = await Promise.all([this.fetchMe(), this.listVaults()]);
    return {
      userId: me.userId,
      maxFileMB: this.cachedMaxFileMB,
      vaults,
    };
  }

  async createVault(vaultId: string): Promise<VaultInfo> {
    const rsp = await this.doRequest("/v1/vaults", {
      method: "POST",
      contentType: "application/json",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: vaultId }),
    });
    const data = parseJsonResponse<Partial<VaultInfo>>(rsp);
    return {
      id: data.id ?? vaultId,
      createdAt: data.createdAt ?? "",
    };
  }

  async deleteVault(vaultId: string): Promise<void> {
    const encodedVault = encodeURIComponent(vaultId);
    await this.doRequest(`/v1/vaults/${encodedVault}`, {
      method: "DELETE",
      allowedStatuses: [204],
    });
  }

  /**
   * Fetch object count and byte usage stats for a remote vault.
   */
  async getVaultStats(vaultId?: string): Promise<VaultStats> {
    const targetVaultId =
      vaultId?.trim() ||
      this.activeVaultId ||
      this.configuredVaultId ||
      "default";
    const encodedVault = encodeURIComponent(targetVaultId);
    const rsp = await this.doRequest(`/v1/vaults/${encodedVault}/stats`, {
      method: "GET",
    });
    const data = parseJsonResponse<Partial<VaultStats>>(rsp);
    return {
      id: data.id ?? targetVaultId,
      objectCount: typeof data.objectCount === "number" ? data.objectCount : 0,
      totalBytes: typeof data.totalBytes === "number" ? data.totalBytes : 0,
      lastModified: data.lastModified ?? "",
    };
  }

  /**
   * Rename a remote vault to a new unused vault ID.
   */
  async renameVault(vaultId: string, newVaultId: string): Promise<VaultInfo> {
    const encodedVault = encodeURIComponent(vaultId);
    const rsp = await this.doRequest(`/v1/vaults/${encodedVault}/rename`, {
      method: "POST",
      contentType: "application/json",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ newId: newVaultId }),
    });
    const data = parseJsonResponse<Partial<VaultInfo>>(rsp);
    if (this.activeVaultId === vaultId) {
      this.activeVaultId = data.id ?? newVaultId;
    }
    return {
      id: data.id ?? newVaultId,
      createdAt: data.createdAt ?? "",
    };
  }

  /**
   * List archived historical versions for a remote object key.
   */
  async listVersions(remoteKey: string): Promise<RemoteVersionInfo[]> {
    const vaultId = this.activeVaultId || this.configuredVaultId || "default";
    const encodedVault = encodeURIComponent(vaultId);
    const rsp = await this.doRequest(
      `/v1/vaults/${encodedVault}/versions?key=${encodeURIComponent(remoteKey)}`,
      { method: "GET" }
    );
    const data = parseJsonResponse<{ versions?: RemoteVersionInfo[] }>(rsp);
    return data.versions ?? [];
  }

  /**
   * Download the raw bytes of a specific historical object version.
   */
  async getVersionContent(
    remoteKey: string,
    versionId: string
  ): Promise<ArrayBuffer> {
    const vaultId = this.activeVaultId || this.configuredVaultId || "default";
    const encodedVault = encodeURIComponent(vaultId);
    const rsp = await this.doRequest(
      `/v1/vaults/${encodedVault}/versions/content?key=${encodeURIComponent(
        remoteKey
      )}&versionId=${encodeURIComponent(versionId)}`,
      { method: "GET" }
    );
    return rsp.arrayBuffer;
  }

  /**
   * List soft-deleted objects in the vault's remote trash.
   */
  async listTrash(): Promise<RemoteTrashItem[]> {
    const vaultId = this.activeVaultId || this.configuredVaultId || "default";
    const encodedVault = encodeURIComponent(vaultId);
    const rsp = await this.doRequest(`/v1/vaults/${encodedVault}/trash`, {
      method: "GET",
    });
    const data = parseJsonResponse<{ items?: RemoteTrashItem[] }>(rsp);
    return data.items ?? [];
  }

  /**
   * Restore a soft-deleted object from remote trash back to live storage.
   */
  async restoreFromTrash(remoteKey: string, trashId?: string): Promise<void> {
    const vaultId = this.activeVaultId || this.configuredVaultId || "default";
    const encodedVault = encodeURIComponent(vaultId);
    await this.doRequest(`/v1/vaults/${encodedVault}/trash/restore`, {
      method: "POST",
      contentType: "application/json",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: remoteKey,
        ...(trashId ? { trashId } : {}),
      }),
    });
  }

  /**
   * Fetch the lightweight vault revision/ETag state for change detection.
   */
  async getVaultState(ifNoneMatchEtag?: string): Promise<VaultStateInfo> {
    const vaultId = this.activeVaultId || this.configuredVaultId || "default";
    const encodedVault = encodeURIComponent(vaultId);
    const headers: Record<string, string> = {};
    if (ifNoneMatchEtag) {
      headers["If-None-Match"] = ifNoneMatchEtag;
    }
    const rsp = await this.doRequest(`/v1/vaults/${encodedVault}/state`, {
      method: "GET",
      headers,
      allowedStatuses: [304, 404],
    });
    if (rsp.status === 304) {
      return {
        notModified: true,
        vaultId,
        etag: ifNoneMatchEtag,
      };
    }
    if (rsp.status === 404) {
      return {
        notModified: false,
        vaultId,
      };
    }
    const data = parseJsonResponse<{
      vaultId?: string;
      revision?: number;
      updatedAt?: string;
    }>(rsp);
    const etag = getHeader(rsp.headers, "ETag");
    return {
      notModified: false,
      vaultId: data.vaultId ?? vaultId,
      revision: typeof data.revision === "number" ? data.revision : undefined,
      etag:
        etag ??
        (typeof data.revision === "number" ? `"${data.revision}"` : undefined),
      updatedAt: data.updatedAt,
    };
  }

  async ensureVault(): Promise<string> {
    const vaults = await this.listVaults();
    if (!this.configuredVaultId) {
      if (vaults.length > 0) {
        const defaultVault = vaults.find((v) => v.id === "default");
        this.activeVaultId = defaultVault ? defaultVault.id : vaults[0].id;
      } else {
        await this.createVault("default");
        this.activeVaultId = "default";
      }
    } else {
      const exists = vaults.some((v) => v.id === this.configuredVaultId);
      if (!exists) {
        await this.createVault(this.configuredVaultId);
      }
      this.activeVaultId = this.configuredVaultId;
    }
    return this.activeVaultId;
  }

  private updateSynthFoldersForKey(
    key: string,
    mtimeSvr: number | undefined,
    mtimeCli: number | undefined,
    ctimeCli: number | undefined,
    realEntities?: Set<string>
  ): void {
    for (const f of getFolderLevels(key, true)) {
      if (realEntities?.has(f)) {
        delete this.synthFoldersCache[f];
        continue;
      }
      const existingMtime = this.synthFoldersCache[f]?.mtimeSvr ?? 0;
      const candidateMtime = mtimeSvr ?? mtimeCli ?? 0;
      if (
        !Object.prototype.hasOwnProperty.call(this.synthFoldersCache, f) ||
        candidateMtime >= existingMtime
      ) {
        this.synthFoldersCache[f] = {
          key: f,
          keyRaw: f,
          size: 0,
          sizeRaw: 0,
          sizeEnc: 0,
          mtimeSvr: mtimeSvr ?? mtimeCli,
          mtimeCli: mtimeCli ?? mtimeSvr,
          ctimeCli,
          synthesizedFolder: true,
        };
      }
    }
  }

  async walk(): Promise<Entity[]> {
    return (await this._walk(false)).filter(
      (x) => x.key !== "" && x.key !== "/"
    );
  }

  async walkPartial(): Promise<Entity[]> {
    return (await this._walk(true)).filter(
      (x) => x.key !== "" && x.key !== "/"
    );
  }

  private async _walk(partial: boolean): Promise<Entity[]> {
    this.synthFoldersCache = {};
    this.walkSizeCache.clear();
    const encodedVault = encodeURIComponent(this.activeVaultId);
    const objects: ServerObjectEntity[] = [];
    let cursor = "";
    let truncated = false;

    do {
      const params = new URLSearchParams();
      if (cursor) {
        params.set("cursor", cursor);
      }
      if (partial) {
        params.set("limit", "10");
      }
      const query = params.toString();
      const path = `/v1/vaults/${encodedVault}/objects${
        query ? `?${query}` : ""
      }`;
      const rsp = await this.doRequest(path, { method: "GET" });
      const data = parseJsonResponse<ListObjectsResponse>(rsp);

      if (data.objects) {
        objects.push(...data.objects);
      }

      if (partial) {
        truncated = false;
      } else {
        truncated = Boolean(data.truncated);
        cursor = data.nextCursor ?? "";
        if (truncated && !cursor) {
          throw new Error(
            "Remote listing truncated is true but no nextCursor provided"
          );
        }
      }
    } while (truncated);

    const res: Entity[] = [];
    const realEntities = new Set<string>();
    for (const obj of objects) {
      const entity = fromServerObjectToEntity(obj);
      realEntities.add(entity.key!);
      if (
        entity.key &&
        !entity.key.endsWith("/") &&
        typeof obj.size === "number" &&
        Number.isFinite(obj.size)
      ) {
        this.walkSizeCache.set(entity.key, obj.size);
      }
      res.push(entity);
      this.updateSynthFoldersForKey(
        entity.key!,
        entity.mtimeSvr,
        entity.mtimeCli,
        entity.ctimeCli,
        realEntities
      );
    }

    for (const folderKey of Object.keys(this.synthFoldersCache)) {
      res.push(this.synthFoldersCache[folderKey]);
    }
    return res;
  }

  private async headObject(key: string): Promise<{
    size: number | undefined;
    etag: string | undefined;
    mtimeCli: number | undefined;
    ctimeCli: number | undefined;
    mtimeSvr: number | undefined;
  }> {
    const encodedVault = encodeURIComponent(this.activeVaultId);
    const path = `/v1/vaults/${encodedVault}/objects?key=${encodeURIComponent(
      key
    )}`;
    const rsp = await this.doRequest(path, { method: "HEAD" });

    const size = parseOptionalInt(getHeader(rsp.headers, "Content-Length"));
    const etag = getHeader(rsp.headers, "ETag");
    const mtimeCli = parseOptionalTimestamp(
      getHeader(rsp.headers, "X-Myna-Mtime-Cli")
    );
    const ctimeCli = parseOptionalTimestamp(
      getHeader(rsp.headers, "X-Myna-Ctime-Cli")
    );
    const lastModified = getHeader(rsp.headers, "Last-Modified");
    let mtimeSvr: number | undefined;
    if (lastModified) {
      const parsedDate = Date.parse(lastModified);
      if (Number.isFinite(parsedDate)) {
        mtimeSvr = parsedDate;
      }
    }

    return {
      size,
      etag,
      mtimeCli: mtimeCli ?? mtimeSvr,
      ctimeCli,
      mtimeSvr: mtimeSvr ?? mtimeCli,
    };
  }

  async stat(key: string): Promise<Entity> {
    if (key.endsWith("/")) {
      if (Object.prototype.hasOwnProperty.call(this.synthFoldersCache, key)) {
        return this.synthFoldersCache[key];
      }
      return {
        key,
        keyRaw: key,
        size: 0,
        sizeRaw: 0,
        sizeEnc: 0,
        synthesizedFolder: true,
      };
    }

    const head = await this.headObject(key);
    const size = head.size ?? 0;
    return {
      key,
      keyRaw: key,
      size,
      sizeRaw: size,
      etag: head.etag,
      mtimeCli: head.mtimeCli,
      ctimeCli: head.ctimeCli,
      mtimeSvr: head.mtimeSvr,
      synthesizedFolder: false,
    };
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    const folderKey = key.endsWith("/") ? key : `${key}/`;
    const synth: Entity = {
      key: folderKey,
      keyRaw: folderKey,
      size: 0,
      sizeRaw: 0,
      sizeEnc: 0,
      mtimeSvr: mtime,
      mtimeCli: mtime,
      ctimeCli: ctime,
      synthesizedFolder: true,
    };
    this.synthFoldersCache[folderKey] = synth;
    return synth;
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const contentType =
      mime.contentType(mime.lookup(key) || DEFAULT_CONTENT_TYPE) ||
      DEFAULT_CONTENT_TYPE;
    const encodedVault = encodeURIComponent(this.activeVaultId);

    let entity: Entity;
    if (content.byteLength <= CHUNK_UPLOAD_THRESHOLD) {
      const path = `/v1/vaults/${encodedVault}/objects/content?key=${encodeURIComponent(
        key
      )}`;
      const rsp = await this.doRequest(path, {
        method: "PUT",
        contentType,
        headers: {
          "Content-Type": contentType,
          "X-Myna-Mtime-Cli": `${mtime}`,
          "X-Myna-Ctime-Cli": `${ctime}`,
        },
        body: content,
      });
      const obj = parseJsonResponse<ServerObjectEntity>(rsp);
      entity = fromServerObjectToEntity(
        {
          key: obj.key ?? key,
          size: obj.size ?? content.byteLength,
          etag: obj.etag,
          mtimeCli: obj.mtimeCli ?? mtime,
          ctimeCli: obj.ctimeCli ?? ctime,
          mtimeSvr: obj.mtimeSvr ?? mtime,
        },
        key
      );
    } else {
      entity = await this.writeFileChunked(
        encodedVault,
        key,
        content,
        contentType,
        mtime,
        ctime
      );
    }

    this.updateSynthFoldersForKey(
      key,
      entity.mtimeSvr ?? mtime,
      entity.mtimeCli ?? mtime,
      entity.ctimeCli ?? ctime
    );
    return entity;
  }

  private async writeFileChunked(
    encodedVault: string,
    key: string,
    content: ArrayBuffer,
    contentType: string,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const initRsp = await this.doRequest(`/v1/vaults/${encodedVault}/uploads`, {
      method: "POST",
      contentType: "application/json",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key,
        contentType,
        mtimeCli: mtime,
        ctimeCli: ctime,
      }),
    });
    const { uploadId } = parseJsonResponse<CreateUploadResponse>(initRsp);
    if (!uploadId) {
      throw new Error("Server did not return uploadId for chunked upload");
    }

    const encodedUploadId = encodeURIComponent(uploadId);
    const queue = new PQueue({ concurrency: UPLOAD_CONCURRENCY });
    const parts: PartInfo[] = [];

    try {
      const tasks: Promise<void>[] = [];
      for (
        let partNumber = 1, start = 0;
        start < content.byteLength;
        partNumber++, start += UPLOAD_CHUNK_SIZE
      ) {
        const end = Math.min(start + UPLOAD_CHUNK_SIZE, content.byteLength);
        const currentPart = partNumber;
        const partStart = start;
        const partEnd = end;

        tasks.push(
          queue.add(async () => {
            const slice = content.slice(partStart, partEnd);
            const partRsp = await this.doRequest(
              `/v1/vaults/${encodedVault}/uploads/${encodedUploadId}/parts/${currentPart}`,
              {
                method: "PUT",
                contentType: DEFAULT_CONTENT_TYPE,
                headers: { "Content-Type": DEFAULT_CONTENT_TYPE },
                body: slice,
              }
            );
            const partData = parseJsonResponse<PartInfo>(partRsp);
            parts.push({
              partNumber: partData.partNumber ?? currentPart,
              etag: partData.etag,
            });
          }) as Promise<void>
        );
      }

      await Promise.all(tasks);

      parts.sort((a, b) => a.partNumber - b.partNumber);
      const completeRsp = await this.doRequest(
        `/v1/vaults/${encodedVault}/uploads/${encodedUploadId}/complete`,
        {
          method: "POST",
          contentType: "application/json",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            parts: parts.map((p) => ({
              partNumber: p.partNumber,
              etag: p.etag,
            })),
          }),
        }
      );

      const obj = parseJsonResponse<ServerObjectEntity>(completeRsp);
      return fromServerObjectToEntity(
        {
          key: obj.key ?? key,
          size: obj.size ?? content.byteLength,
          etag: obj.etag,
          mtimeCli: obj.mtimeCli ?? mtime,
          ctimeCli: obj.ctimeCli ?? ctime,
          mtimeSvr: obj.mtimeSvr ?? mtime,
        },
        key
      );
    } catch (err) {
      queue.clear();
      try {
        await this.doRequest(
          `/v1/vaults/${encodedVault}/uploads/${encodedUploadId}`,
          {
            method: "DELETE",
            allowedStatuses: [204, 200, 404],
          }
        );
      } catch {
        // Best-effort abort cleanup.
      }
      throw err;
    }
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    if (key.endsWith("/")) {
      throw new Error(`you should not call readFile on folder ${key}`);
    }

    const cachedSize = this.walkSizeCache.get(key);
    const size =
      cachedSize !== undefined && cachedSize <= LARGE_DOWNLOAD_THRESHOLD
        ? cachedSize
        : (await this.headObject(key)).size;
    if (size === 0) {
      return new ArrayBuffer(0);
    }

    const encodedVault = encodeURIComponent(this.activeVaultId);
    const contentPath = `/v1/vaults/${encodedVault}/objects/content?key=${encodeURIComponent(
      key
    )}`;

    if (size !== undefined && size > LARGE_DOWNLOAD_THRESHOLD) {
      const out = new Uint8Array(size);
      for (let start = 0; start < size; start += DOWNLOAD_CHUNK_SIZE) {
        const end = Math.min(start + DOWNLOAD_CHUNK_SIZE - 1, size - 1);
        const expectedLen = end - start + 1;
        const rsp = await this.doRequest(contentPath, {
          method: "GET",
          headers: {
            Range: `bytes=${start}-${end}`,
          },
          allowedStatuses: [200, 206],
        });

        if (
          rsp.status === 200 &&
          start === 0 &&
          rsp.arrayBuffer.byteLength === size
        ) {
          return rsp.arrayBuffer;
        }
        if (rsp.arrayBuffer.byteLength !== expectedLen) {
          throw new Error(
            `Range slice length mismatch for ${key}: expected ${expectedLen}, got ${rsp.arrayBuffer.byteLength}`
          );
        }
        out.set(new Uint8Array(rsp.arrayBuffer), start);
      }
      return out.buffer;
    }

    const rsp = await this.doRequest(contentPath, { method: "GET" });
    return rsp.arrayBuffer;
  }

  async rename(_key1: string, _key2: string): Promise<void> {
    throw new Error("rename not implemented for remote");
  }

  async rm(key: string): Promise<void> {
    if (key === "/") {
      return;
    }
    if (key.endsWith("/")) {
      delete this.synthFoldersCache[key];
      return;
    }

    const encodedVault = encodeURIComponent(this.activeVaultId);
    const path = `/v1/vaults/${encodedVault}/objects?key=${encodeURIComponent(
      key
    )}`;
    await this.doRequest(path, {
      method: "DELETE",
      allowedStatuses: [204, 200, 404],
    });
  }

  async checkConnect(callbackFunc?: any): Promise<boolean> {
    try {
      await this.fetchMe();
      await this.ensureVault();
    } catch (err) {
      console.debug(err);
      callbackFunc?.(err);
      return false;
    }
    return await this.checkConnectCommonOps(callbackFunc);
  }

  async getUserDisplayName(): Promise<string> {
    if (this.cachedUserId) {
      return this.cachedUserId;
    }
    const me = await this.fetchMe();
    return me.userId;
  }

  async revokeAuth(): Promise<void> {
    return Promise.resolve();
  }

  allowEmptyFile(): boolean {
    return true;
  }
}
