# Myna Sync Cloud-Agnostic Architecture

Myna Sync (`myna-sync`) is a unified, cloud-agnostic Obsidian vault synchronization service composed of a lightweight Obsidian client plugin (`myna-sync-plugin`) and a stateless Go sync gateway (`myna-sync-server`) backed by pluggable cloud object storage (`BlobStore`, initially Google Cloud Storage on Cloud Run and extensible to AWS S3 and compatible stores). Replacing the AWS S3 REST/SigV4 wire protocol with a purpose-built HTTPS/JSON-and-binary API lets users connect using only a service **Endpoint URL** and an issued **Bearer Access Token**, moves all storage bucket/region/credential details inside `myna-sync-server`, removes the heavy `@aws-sdk/*` dependency tree from `myna-sync-plugin`, and preserves client-side end-to-end encryption (`FakeFsEncrypt`) and the existing sync planner (`sync.ts`).

---

## Terms

* **`myna-sync`**: The unified Obsidian synchronization service and product umbrella (shown to users as **Myna Sync**). *Avoid: `remotely-save`, `remotely-sync`.*
* **`myna-sync-plugin`**: The Obsidian client plugin project (currently in `myna-sync/`, renaming to `myna-sync-plugin/`) handling vault diffing, client-side encryption, and remote sync calls. *Avoid: `client S3 SDK`.*
* **`myna-sync-server`**: The cloud-agnostic Go backend gateway (evolving from `s3-gateway/`, renaming to `myna-sync-server/`) sitting between plugin requests and cloud block storage. *Avoid: `s3-gateway`.*
* **`BlobStore`**: The server-side storage driver contract hiding provider buckets, regions, and credentials behind uniform object operations. *Avoid: `S3 wire protocol`.*

---

## Why

The initial prototype (`s3-gateway` + `myna-sync`) forced the backend to emulate AWS S3 endpoints and SigV4 authentication so that the client plugin could reuse `@aws-sdk/client-s3`. That coupling required plugin users to understand and enter S3-specific internals (bucket name, region, path-style URL flag, access key ID, secret access key) and forced the plugin to bundle large AWS SDK and Node browser polyfills while paying S3 protocol workarounds (such as `N+1` `HeadObject` requests when `ListObjectsV2` omits `x-amz-meta-*` headers).

Moving away from S3 as the **client–server wire protocol** simplifies the user contract to just two inputs—an **Endpoint URL** for the service instance and **proof of access**—while preserving the clean two-actor infrastructure model: a gateway server holding auth, routing, and sync-API logic sitting in front of a cloud block/object storage service (starting on GCP Cloud Run + GCS, and easily portable to AWS S3 or other providers behind `BlobStore`).

---

## Locked decisions

### 1. Multi-user tenant isolation on a shared `myna-sync-server` deployment (Q1)

**Decision:** **Option A — Multi-user service**: each user authenticates individually, and `myna-sync-server` isolates their vaults under a server-enforced tenant prefix (`tenants/<userId>/vaults/<vaultId>/<key>`).

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Multi-user service with server-enforced tenant prefix** | good | good | mixed | good |
| B. Single-owner / household self-hosted instance with shared credentials | mixed | mixed | good | mixed |

* **Why A won & trade-off:** Supporting per-user credentials directly enables giving each user an endpoint URL plus personal proof of access, lets one Cloud Run instance and GCS bucket serve multiple users cleanly, and scales to zero when idle. Its weakest axis is **risk**: multi-tenancy requires strict path-traversal rejection and server-derived tenant prefixing on every request so one user can never read or overwrite another tenant's objects.
* **Why B lost:** Requiring every user to deploy and maintain their own Cloud Run service and cloud bucket hurts onboarding UX and multiplies infrastructure overhead, and retrofitting tenant isolation onto a single-owner credential model later is invasive.

---

### 2. Clean protocol cutover off S3 (Q2)

**Decision:** **Option A — Clean cutover**: rename `s3-gateway` to `myna-sync-server`, replace S3 REST/SigV4 endpoints with the new `/v1` HTTP/JSON API, and replace `FakeFsS3` in `myna-sync-plugin` with a lightweight `FakeFsRemote` using Obsidian's `requestUrl`.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Clean cutover (`myna-sync-server` `/v1` API + `FakeFsRemote`)** | good | good | mixed | good |
| B. Dual-protocol bridge (legacy S3 + `/v1` API in `myna-sync-server`) | good | mixed | good | mixed |
| C. Side-by-side (`s3-gateway` frozen; new `myna-sync-server/` directory) | mixed | mixed | good | mixed |

* **Why A won & trade-off:** Because `myna-sync-plugin` is pre-1.0 (`0.1.0`) with no external user base yet, cutting over cleanly removes `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `@aws-sdk/signature-v4-crt`, `aws-crt`, `@smithy/*`, and Node browser polyfills from the plugin bundle immediately and keeps the Go server focused on a single protocol. Its weakest axis is **risk**: once deployed to the existing Cloud Run service, legacy S3 clients (like `remotely-save`) can no longer connect to that URL unless an older revision or separate service is kept up during transition.
* **Why B & C lost:** Maintaining dual S3 + `/v1` routers and two `FakeFs` remote implementations (Option B) or duplicating the Go codebase into a separate folder (Option C) increases code and maintenance cost for zero active legacy users.

---

### 3. Pure `BlobStore` without a per-file metadata database (Q3)

**Decision:** **Option A — Pure `BlobStore` (zero per-file DB)**: store `mtimeCli` and `ctimeCli` directly in object metadata; GCS returns `attrs.Metadata` in a single listing pass (`gcs.go`), and any future `S3Driver` handles server-side `HeadObject` fan-out or object-manifest caching.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Pure `BlobStore` (timestamps in object metadata, no per-file DB)** | mixed | mixed | good | good |
| B. Metadata DB (Postgres/Firestore/SQLite) + `BlobStore` | good | good | mixed | mixed |

* **Why A won & trade-off:** Keeping file state inside `BlobStore` preserves the minimal two-actor stateless architecture (Cloud Run + cloud bucket) with zero database provisioning, zero DB-to-blob consistency drift, and one-pass accurate timestamp listings on GCP out of the box while keeping `sync.ts` and `metadataOnRemote.ts` intact. Its weakest axes are **user experience** and **technical correctness**: AWS S3 `ListObjectsV2` omits `x-amz-meta-*` custom headers (forcing server-side `HeadObject` fan-out or manifest caching when an `S3Driver` is added later), and delta-sync cursors or atomic server-side renames are harder without an index.
* **Why B lost:** Introducing a database (Cloud SQL, Firestore, or SQLite/Litestream) adds recurring infrastructure cost, cloud-specific DB setup, and two-phase drift risks (orphaned blobs or dangling DB rows) that are premature at this stage.

---

### 4. Issued Bearer Access Tokens as proof of access (Q4)

**Decision:** **Option A — Issued Bearer access tokens**: `myna-sync-plugin` sends `Authorization: Bearer <token>` on every request, validated by a pluggable `Authenticator` interface in `myna-sync-server`.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Issued Bearer access tokens (`Authenticator` interface)** | mixed | good | good | good |
| B. Built-in email + password login (`POST /v1/auth/login`) + user store | good | mixed | mixed | good |
| C. External OIDC / Identity Provider (OAuth PKCE + JWKS validation) | mixed | good | mixed | mixed |

* **Why A won & trade-off:** Issued Bearer tokens keep `myna-sync-server` stateless and database-free, avoid storing/hashing passwords or handling mobile OAuth deep-link redirects (`isDesktopOnly: false`), and isolate auth behind a Go `Authenticator` interface so email/password or OIDC can be plugged in later without touching sync endpoints. Its weakest axis is **user experience**: users paste an issued token into plugin settings rather than logging in with an email and password inside Obsidian.
* **Why B & C lost:** Built-in password auth (Option B) adds password storage, reset, and brute-force protection liability to an otherwise stateless server; external OIDC (Option C) adds third-party IdP setup/cost and cross-platform OAuth redirect complexity on mobile.

---

### 5. Server-managed Vault IDs for multi-vault isolation (Q5)

**Decision:** **Option A — Server-managed Vault IDs**: `GET /v1/vaults` lists vault prefixes under `tenants/<userId>/vaults/`; on single-vault setups `myna-sync-plugin` auto-selects (or auto-creates `default`), and on multi-vault setups the user picks or creates a vault in settings.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Server-managed Vault IDs (`GET /v1/vaults`)** | good | good | good | mixed |
| B. Client-derived Obsidian vault folder name + optional override | mixed | mixed | mixed | good |
| C. Single vault per user credential (`tenants/<userId>/` only) | poor | good | good | good |

* **Why A won & trade-off:** Using server-managed vault IDs keeps initial setup to Endpoint URL + Access Token while preventing accidental remote vault splits when desktop and mobile devices use different local vault folder names (or when a local folder is renamed). Its weakest axis is **cost**: setup and connectivity checks issue one extra prefix-listing call to `/v1/vaults`, though regular sync cycles use the cached `vaultId` directly.
* **Why B & C lost:** Deriving keys from the local Obsidian folder name (Option B) silently disconnects or forks remote data if devices name folders differently; limiting accounts to a single vault (Option C) forces multi-vault users to juggle multiple access tokens.

---

### 6. Gateway-terminated 5 MB chunked uploads for large attachments (Q6)

**Decision:** **Option A — Chunked uploads through `myna-sync-server`**: files > 5 MB upload in `<= 5 MB` parts (`POST .../uploads` → `PUT .../parts/{n}` → `POST .../complete`), assembled on the backend via `BlobStore` (`Compose` on GCS, Multipart on S3, file append on `LocalDriver`).

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Gateway-terminated 5 MB chunked uploads (`BlobStore` Compose/Multipart)** | good | good | good | mixed |
| B. Presigned / Signed direct-to-storage URLs | good | mixed | mixed | good |
| C. Single-PUT only with ~20 MB file size cap | poor | mixed | good | good |

* **Why A won & trade-off:** Gateway-terminated 5 MB chunks stay safely below Cloud Run's 32 MB HTTP/1.1 request ceiling and Obsidian `requestUrl` memory bounds, reuse `gcs.go`'s `ComposerFrom` logic, keep cloud buckets completely private, and work uniformly across GCS, AWS S3, R2, and `LocalDriver` without bucket CORS policies or IAM `signBlob` permissions. Its weakest axis is **cost**: attachment bytes > 5 MB transit through Cloud Run egress and server memory rather than hitting object storage directly.
* **Why B & C lost:** Presigned URLs (Option B) require provider-specific CORS/IAM signing permissions and cannot support `LocalDriver` without maintaining a proxied fallback anyway; a hard ~20 MB cap (Option C) breaks syncing PDFs, audio, and large vault attachments.

---

### 7. Stateless signed tokens + cached revocation list (Q7)

**Decision:** **Option A — Stateless signed tokens + optional `_system/revoked.json`**: an operator CLI (`myna-sync-server token mint`) signs compact HMAC-SHA256 or Ed25519 tokens using a server signing secret; `myna-sync-server` verifies signatures in CPU with zero storage calls per request and checks a short-TTL cached `_system/revoked.json` object in `BlobStore` for revoked token IDs (`jti`).

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Stateless signed tokens + cached `_system/revoked.json`** | good | good | mixed | good |
| B. Hashed token registry in `BlobStore` (`_system/tokens.json`) | good | mixed | good | mixed |
| C. Static token map in env / Secret Manager (`MYNA_AUTH_TOKENS`) | mixed | good | good | good |

* **Why A won & trade-off:** Stateless signed tokens allow instant user onboarding via CLI without Cloud Run redeploys, avoid read/write races on a central JSON registry, and require zero per-request storage lookups. Its weakest axis is **risk**: compromising the master signing key invalidates all issued tokens until rotated, and revoking an individual token waits up to the `_system/revoked.json` cache TTL (e.g., 30–60s) across warm Cloud Run instances.
* **Why B & C lost:** Concurrent edits to a single `_system/tokens.json` file (Option B) risk lost updates without generation preconditions and add periodic storage reads; environment-variable token maps (Option C) force a new Cloud Run revision whenever a user is added or revoked.

---

### 8. Stateless upload session tokens & HTTP `Range` downloads (Q8)

**Decision:** **Option A — HMAC-sealed `uploadId` tokens + client-supplied `{partNumber, etag}` on `complete` + HTTP `Range` downloads for files > 16 MB**: `POST .../uploads` encodes `{ userId, vaultId, key, backendUploadId, contentType, mtimeCli, ctimeCli, exp }` into an HMAC-authenticated `uploadId` instead of holding an in-memory map (`g.uploads` in `gcs.go`); the plugin submits the returned `{ partNumber, etag }` array to `complete`, and fetches files > 16 MB in `<= 8 MB` `Range` slices.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. HMAC-sealed `uploadId` + client `{partNumber, etag}` + `Range` downloads** | good | good | mixed | good |
| B. Persist upload session JSON in `BlobStore` (`_uploads/<id>/session.json`) | good | good | mixed | mixed |
| C. Pin Cloud Run to `maxScale: 1` with in-memory `g.uploads` | mixed | poor | mixed | good |

* **Why A won & trade-off:** Replacing `gcs.go`'s in-memory `g.uploads` map with an HMAC-sealed `uploadId` lets any Cloud Run container handle any part or completion request, supports both GCS `Compose` and S3 `CompleteMultipartUpload` without extra session-file I/O, and keeps `256Mi` Cloud Run containers below the 32 MB HTTP/1.1 limit during large downloads via `Range`. Its weakest axis is **risk**: crashed or abandoned uploads leave temporary part blobs under `_uploads/` until a cloud bucket lifecycle rule automatically deletes objects older than 24 hours.
* **Why B & C lost:** Writing session JSON files (Option B) adds extra `Put`/`Get`/`Delete` roundtrips per upload; pinning `maxScale: 1` (Option C) loses horizontal scaling and breaks in-flight uploads across Cloud Run restarts or deploys.

---

### 9. Repository & Obsidian manifest naming boundary (Q9)

**Decision:** **Option A — Rename codebase subprojects while preserving Obsidian plugin ID**: rename `myna-sync/` → `myna-sync-plugin/` (`package.json` `"name": "myna-sync-plugin"`), rename `s3-gateway/` → `myna-sync-server/` (`go.mod` `module myna-sync-server`, `Dockerfile` binary, Cloud Run service/SA in `deploy/`), and keep `manifest.json` `"id": "myna-sync"` and `"name": "Myna Sync"` (along with `myna-sync-db`).

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Rename projects to `myna-sync-plugin` / `myna-sync-server`; keep `manifest.json` `id: "myna-sync"`** | good | good | good | good |
| B. Also change `manifest.json` `id` to `"myna-sync-plugin"` | mixed | mixed | mixed | good |

* **Why A won & trade-off:** Option A is **best on every axis and costs nothing here**: keeping `manifest.json` `id` as `myna-sync` matches the unified service name, follows Obsidian community plugin ID conventions (avoiding redundant `-plugin` suffixes), and preserves existing `.obsidian/plugins/myna-sync/` directories, `SecretStorage` keys, and `myna-sync-db` IndexedDB state while clearly distinguishing frontend (`myna-sync-plugin`) and backend (`myna-sync-server`) in the workspace.
* **Why B lost:** Changing `manifest.json` `id` breaks existing vault plugin paths and stored plugin configuration without adding value.

---

### 10. Cloud-native Object Versioning for accidental deletion recovery (Q10)

**Decision:** **Option A — Cloud-native Object Versioning + lifecycle retention**: enable GCS Object Versioning (and S3 Versioning when running on AWS) with a 30-day noncurrent version TTL; `myna-sync-server` issues normal `Put` and `Delete` calls with zero soft-delete logic.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Cloud-native Object Versioning + 30-day lifecycle TTL** | good | good | good | mixed |
| B. Server-managed `_trash/` prefix (copy-then-delete) | good | mixed | mixed | mixed |
| C. Hard delete only (local Obsidian `.trash` only) | mixed | good | poor | good |

* **Why A won & trade-off:** Object Versioning protects every vault against buggy syncs or accidental bulk deletes uniformly across GCP and AWS with zero server complexity or latency penalty. Its weakest axis is **cost**: keeping noncurrent object versions for 30 days increases bucket storage usage proportionally to edit churn.
* **Why B & C lost:** Server-side `_trash/` copy-before-delete (Option B) adds latency and non-atomic failure modes to every `DELETE`; hard deletes (Option C) leave no remote recovery path if a client wipes a vault.

---

### 11. Long-lived revocable API tokens (Q11)

**Decision:** **Option A — Long-lived signed tokens (no default expiry, optional `exp`, revocable via `_system/revoked.json`)**: tokens carry `{ sub: userId, jti: tokenId, iat, maxFileMB?, exp? }` and are stored in Obsidian `SecretStorage`.

| Option | User experience | Technical correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **A. Long-lived signed tokens revocable via `_system/revoked.json`** | good | good | mixed | good |
| B. Short-lived access JWT + rotating refresh token (`POST /v1/auth/refresh`) | mixed | mixed | good | mixed |

* **Why A won & trade-off:** Background Obsidian sync runs unattended across desktop and mobile devices for weeks; long-lived API tokens eliminate token-expiry interruptions and refresh-rotation race conditions across devices in a database-free backend. Its weakest axis is **risk**: a leaked token remains valid until its `jti` is explicitly added to `_system/revoked.json`.
* **Why B lost:** Refresh-token rotation requires mutable server-side token-family state (conflicting with a stateless zero-DB backend) and risks spurious logouts when multiple devices refresh concurrently or stay offline past refresh expiry.

---

## Routine choices

* **Legacy S3 config handling in `myna-sync-plugin` (Q12):** **Option A** — silently ignore legacy `s3` keys on load and start cleanly with `remote: { endpointUrl, tokenSecretId, vaultId }`, avoiding throwaway migration notices since there are zero external users yet.

---

## Blueprint for Implementation (Self-Contained Reference)

### Storage Key Layout (`BlobStore`)
All keys live inside one configured bucket/container (hidden from clients inside the active `BlobStore` driver):
* System state:
  * `_system/revoked.json` — `{"revoked": [{"jti": "...", "revokedAt": "..."}]}`
* User vault data:
  * `tenants/<userId>/vaults/<vaultId>/<objectKey>` — `<objectKey>` is the vault-relative path (or OpenSSL-encrypted key when `FakeFsEncrypt` is active).
  * Empty vault marker (created on `POST /v1/vaults` so empty vaults appear in `GET /v1/vaults`): `tenants/<userId>/vaults/<vaultId>/.myna-vault` (filtered out of object listings).
* Chunked upload staging (lifecycle-expired after 24h):
  * `_uploads/<userId>/<uploadNonce>/part-<n>` (for GCS/Local; S3 uses native multipart upload parts).

### HTTP API Contract (`myna-sync-server` `/v1`)
All `/v1/*` routes except `/_health` require `Authorization: Bearer <token>` and enforce CORS for Obsidian origins (`app://obsidian.md`, `capacitor://localhost`, `http://localhost`):
* `GET /_health` → `200 {"status":"ok"}` (unauthenticated Cloud Run probe).
* `GET /v1/me` → `200 {"userId":"...", "maxFileMB": ...}` (verifies connectivity & auth without mutating storage).
* `GET /v1/vaults` → `200 {"vaults":[{"id":"default", "createdAt":"..."}]}` (lists immediate prefixes under `tenants/<userId>/vaults/`; if empty, plugin calls `POST /v1/vaults` to initialize `default` or user picks/creates one).
* `POST /v1/vaults` → body `{"id":"..."}` → `201 {"id":"..."}` (validates slug `[a-z0-9_-]{1,64}` and writes `.myna-vault` marker).
* `GET /v1/vaults/{vaultId}/objects?cursor=&limit=&prefix=` → `200`:
  ```json
  {
    "objects": [
      { "key": "notes/hello.md", "size": 1234, "etag": "\"...\"", "mtimeCli": 1733450000000, "ctimeCli": 1733400000000, "mtimeSvr": 1733450001000 }
    ],
    "nextCursor": "...",
    "truncated": false
  }
  ```
* `HEAD /v1/vaults/{vaultId}/objects?key=<url-encoded>` → `200` with `Content-Length`, `ETag`, `X-Myna-Mtime-Cli`, `X-Myna-Ctime-Cli`, `Last-Modified`. *(Passing `key` as a query parameter—or safely decoded path suffix—avoids URL-encoding edge cases with slashes and encrypted base64/special characters across proxies.)*
* `GET /v1/vaults/{vaultId}/objects/content?key=<url-encoded>` (supports `Range: bytes=start-end`) → `200` or `206` binary stream + metadata headers.
* `PUT /v1/vaults/{vaultId}/objects/content?key=<url-encoded>` (for `<= 5 MB` files; headers `Content-Type`, `X-Myna-Mtime-Cli`, `X-Myna-Ctime-Cli`) → `200` returning object JSON (`Entity` metadata).
* `DELETE /v1/vaults/{vaultId}/objects?key=<url-encoded>` → `204` (idempotent; deleting missing key succeeds).
* `POST /v1/vaults/{vaultId}/uploads` (body `{"key":"...","contentType":"...","mtimeCli":...,"ctimeCli":...}`) → `201 {"uploadId":"<hmac-sealed-token>"}`.
* `PUT /v1/vaults/{vaultId}/uploads/{uploadId}/parts/{partNumber}` (binary body `<= 5 MB`) → `200 {"partNumber":1,"etag":"...","size":...}`.
* `POST /v1/vaults/{vaultId}/uploads/{uploadId}/complete` (body `{"parts":[{"partNumber":1,"etag":"..."}]}`) → `200` returning finalized object JSON.
* `DELETE /v1/vaults/{vaultId}/uploads/{uploadId}` → `204` (best-effort abort/cleanup).

### `BlobStore` Go Interface (`myna-sync-server/internal/storage`)
Bucket name, region, endpoint, and provider credentials live inside each driver struct, not in method parameters:
* `List(ctx, prefix, cursor, limit) (*ListResult, error)` — returns `BlobInfo { Key, Size, ETag, LastModified, ContentType, Metadata }`.
* `Stat(ctx, key) (*BlobInfo, error)`
* `Get(ctx, key, byteRange *ByteRange) (io.ReadCloser, *BlobInfo, error)`
* `Put(ctx, key, body io.Reader, size int64, contentType string, meta map[string]string) (*BlobInfo, error)`
* `Delete(ctx, key) error`
* `CreateChunkedUpload(ctx, key, contentType, meta) (backendUploadID string, err error)`
* `UploadChunk(ctx, key, backendUploadID string, partNumber int, body io.Reader, size int64) (*ChunkInfo, error)`
* `CompleteChunkedUpload(ctx, key, backendUploadID string, chunks []ChunkInfo, contentType string, meta map[string]string) (*BlobInfo, error)`
* `AbortChunkedUpload(ctx, key, backendUploadID string) error`
* `ListPrefixes(ctx, prefix) ([]string, error)` — lists immediate sub-prefixes for `GET /v1/vaults`.

Drivers:
1. `GCSDriver` (`STORAGE_BACKEND=gcs`, initial production on Cloud Run) — streams `Put`/`Get` with `Range`, uses `ComposerFrom` for chunked assembly, and reads `attrs.Metadata` in `List`.
2. `S3Driver` (`STORAGE_BACKEND=s3`, AWS S3 / R2 / B2 / MinIO via `aws-sdk-go-v2`) — uses native S3 multipart uploads and handles `List` + concurrent server-side `HeadObject` fan-out (bounded worker pool) when `mtime`/`ctime` custom headers are needed.
3. `LocalDriver` (`STORAGE_BACKEND=local`) — local filesystem driver for integration tests and single-host Docker usage.

### `myna-sync-plugin` Changes
* Rename directory `myna-sync/` → `myna-sync-plugin/` and `package.json` `"name": "myna-sync-plugin"`; keep `manifest.json` `"id": "myna-sync"`, `"name": "Myna Sync"`.
* Remove `@aws-sdk/*`, `aws-crt`, `@smithy/*`, and Node browser polyfills (`crypto-browserify`, `stream-browserify`, `url`, `buffer` where unused by OpenSSL cipher — check `encryptOpenSSL.ts` before dropping `buffer`).
* Replace `FakeFsS3` (`src/fsS3.ts`) with `FakeFsRemote` (`src/fsRemote.ts`) implementing `FakeFs` (`walk`, `walkPartial`, `stat`, `mkdir`, `writeFile`, `readFile`, `rename` [unsupported initially], `rm`, `checkConnect`, `allowEmptyFile`) over Obsidian's `requestUrl`.
* Simplify `MynaSyncPluginSettings` (`src/baseTypes.ts`) and `settings.ts` to `serviceType: "myna"` and `remote: { endpointUrl, tokenSecretId, vaultId }`, keeping `FakeFsEncrypt` (`passwordSecretId`) and `configPersist.ts` `SecretStorage` integration intact.

---

## Verified facts

* `myna-sync/src/fsAll.ts`: `FakeFs` defines the entire client remote storage contract (`walk`, `walkPartial`, `stat`, `mkdir`, `writeFile`, `readFile`, `rename`, `rm`, `checkConnect`, `checkConnectCommonOps`).
* `myna-sync/src/fsEncrypt.ts` & `myna-sync/src/fsGetter.ts`: `FakeFsEncrypt` wraps whatever `FakeFs` instance `getClient()` returns, so client-side E2EE operates independently of the transport protocol.
* `myna-sync/src/fsS3.ts`: `FakeFsS3` uses `@aws-sdk/client-s3` + `@aws-sdk/lib-storage` (5 MB parts) + `ObsHttpHandler` wrapping Obsidian `requestUrl`; `useAccurateMTime` defaults to `false` because S3 `ListObjectsV2` omits custom metadata and enabling it triggers `N+1` `HeadObjectCommand` calls; `mkdir` only caches synthesized folders in memory; `rename` throws `"rename not implemented for s3"`.
* `myna-sync/manifest.json` & `myna-sync/package.json`: plugin `"id"` is `"myna-sync"`, display `"name"` is `"Myna Sync"`, `"version"` is `"0.1.0"`, `"isDesktopOnly"` is `false`, and dependencies include `@aws-sdk/*`, `aws-crt`, `@smithy/*`, and browser polyfills.
* `myna-sync/src/configPersist.ts`: runtime secrets are stripped before saving `data.json` and resolved via Obsidian `SecretStorage`.
* `s3-gateway/internal/storage/storage.go`: `StorageDriver` currently accepts `bucket string` on every method and embeds S3 multipart XML tags.
* `s3-gateway/internal/storage/gcs.go`: `GCSDriver.ListObjectsV2` already retrieves `attrs.Metadata` in a single `bkt.Objects()` pass (currently buffering objects in memory to sort/paginate); `CreateMultipartUpload`/`UploadPart`/`CompleteMultipartUpload` uses GCS `ComposerFrom` (max 32 parts per round) backed by an in-memory `g.uploads` map.
* `s3-gateway/deploy/service.yaml`: Cloud Run runs with `minScale: "0"`, `maxScale: "5"`, `containerConcurrency: 80`, `memory: 256Mi`, and an unauthenticated `/_health` probe.
* `s3-gateway/go.mod`: already imports both `cloud.google.com/go/storage` and `github.com/aws/aws-sdk-go-v2/service/s3`.

---

## Risks

* **Abandoned chunked uploads:** Crashed or interrupted client uploads leave temporary blobs under `_uploads/` because `uploadId` is stateless; mitigate with a mandatory 24-hour bucket lifecycle deletion rule on `_uploads/` in Terraform/deploy scripts.
* **Cloud Run `256Mi` memory pressure & 32 MB HTTP/1.1 cap:** Proxying concurrent chunked uploads and `Range` downloads requires strict streaming (`io.Copy` without buffering whole parts in RAM) and bounded concurrency on `myna-sync-plugin`.
* **Future AWS S3 `List` latency:** Because `S3Driver` cannot read `x-amz-meta-*` from `ListObjectsV2`, walking large vaults on AWS S3 requires bounded concurrent server-side `HeadObject` calls until/unless an object-manifest cache is added.
* **Long-lived signing key & revocation lag:** Compromising the HMAC/Ed25519 token signing secret requires rotating the secret and re-minting all user tokens; individual `jti` revocations take up to the `_system/revoked.json` cache TTL to reach all warm Cloud Run instances.
* **Object Versioning storage cost:** Retaining 30 days of noncurrent object versions increases GCS/S3 storage bills on frequently edited large binaries; tune retention days or exclude large binary prefixes if needed.
* **Clean cutover downtime:** Removing S3 routes from the renamed `myna-sync-server` breaks any legacy `remotely-save` S3 connection pointed at the same Cloud Run URL.

---

## Deferred

* **Metadata database & delta sync (`?since=cursor`) / atomic server-side renames:** Deferred until vault sizes or SaaS multi-tenant requirements outgrow full-walk `BlobStore` listings (would reopen Q3).
* **Email+password or OIDC user login flows:** Deferred behind the Go `Authenticator` interface; reopen Q4 when self-service user registration is needed beyond CLI-minted tokens.
* **Direct-to-storage presigned upload/download URLs:** Deferred behind optional `BlobStore` capability; reopen Q6 if Cloud Run bandwidth costs or very large binary attachments become a bottleneck.
* **Client-side `FakeFsEncrypt` & `sync.ts` protocol overhaul:** Kept unchanged; `myna-sync-server` treats encrypted keys and `_remotely-save-metadata-on-remote.bin` opaquely.

---

## Open threads

* None — all architectural branches and open questions from the session were resolved.
