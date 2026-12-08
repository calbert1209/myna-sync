# Local Home-Network Deployment & Tunnel-Readiness Plan

Enable operators to self-host `myna-sync-server` on a home-network machine (Linux mini-PC, Raspberry Pi, NAS, or always-on macOS host) via Docker Compose, persist vault data directly to a host folder for straightforward OS backups, and expose the server cleanly through an external tunnel service (such as Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy) without bundling or managing the tunnel itself.

---

## Locked Design Decisions

1. **Primary Runtime**: Docker Compose building locally from source (`docker compose up -d --build`) for native `amd64`/`arm64` support without requiring a container registry or host Go toolchain.
2. **Host-Friendly Persistence**: Bind-mount a plain host folder (`${LOCAL_DATA_DIR:-./data}:/data`) with configurable `${MYNA_UID}:${MYNA_GID}` container execution so host backup tools (`restic`, `rsync`, Time Machine, ZFS/NAS snapshots) can read vault files directly without `root` permission conflicts.
3. **Production-Hardened `LocalBlobStore`**:
   - Cache `etag`, `size`, and `mtime_unix_nano` inside `.meta.json` sidecars so `List` and `Stat` do not re-read and MD5-hash every byte of every file in the vault on each sync cycle.
   - Periodically purge abandoned `_uploads/chunks/<uploadId>` staging directories older than 24 hours (matching the 1-day `_uploads/` lifecycle policy used on GCS).
4. **Tunnel-First Network Topology**:
   - Bind the host port to `127.0.0.1:8080` by default (`${LISTEN_HOST:-127.0.0.1}:${PORT:-8080}:8080`) so unencrypted HTTP traffic is not exposed to the local LAN when the tunnel daemon runs on the same machine.
   - Attach the container to an explicit named Docker bridge network (`myna-sync-net`) so a containerized tunnel daemon can reach `http://myna-sync-server:8080` internally, while operators running a tunnel on a separate router/NAS can set `LISTEN_HOST=0.0.0.0`.
   - Assume dedicated subdomain routing (e.g., `https://sync.example.com` → `/:8080`), noting that 5 MB chunked uploads and 8 MB `Range` downloads in [`fsRemote.ts`](../../myna-sync-plugin/src/fsRemote.ts#L16-L21) already stay well within Cloudflare Tunnel's 100 MB request-body limit.
5. **Internet-Exposure Hardening**:
   - Add `http.Server` read/write/idle timeouts, structured privacy-preserving request and auth-failure logging, opt-in trusted-proxy client IP extraction (`CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`), and lightweight per-IP failed-authentication rate limiting.
6. **Directory Reorganization & Operator Tooling**:
   - Reorganize `myna-sync-server/deploy/` into `deploy/gcp/` and `deploy/local/` (sharing `deploy/verify_e2e.sh`).
   - Provide `deploy/local/manage.sh` for zero-Go secret initialization, container lifecycle, token minting/revocation, and local/tunnel E2E smoke testing, paired with `docs/local-deployment-guide.md`.

---

## Tunnel Integration Topologies

```mermaid
flowchart LR
    Client["Obsidian (Desktop & Mobile)"] -->|"HTTPS + Bearer Token"| Edge["Tunnel Edge (e.g. Cloudflare)"]

    subgraph Home["Home Network"]
        direction TB
        subgraph Host["Home Server Host"]
            direction TB
            T1["Pattern A: Host Tunnel Daemon"] -->|"http://127.0.0.1:8080"| Loopback["Host Port (LISTEN_HOST=127.0.0.1)"]
            subgraph DockerNet["Docker Network: myna-sync-net"]
                T2["Pattern B: Containerized Tunnel"] -->|"http://myna-sync-server:8080"| Srv["myna-sync-server (:8080)"]
            end
            Loopback --> Srv
            Srv -->|"Bind Mount (MYNA_UID:MYNA_GID)"| Data["Host Folder (./data)"]
        end
        T3["Pattern C: Router / NAS Tunnel"] -->|"http://<host-lan-ip>:8080 (LISTEN_HOST=0.0.0.0)"| Srv
    end

    Edge -.->|"Encrypted Outbound Tunnel"| T1
    Edge -.->|"Encrypted Outbound Tunnel"| T2
    Edge -.->|"Encrypted Outbound Tunnel"| T3
```

> [!IMPORTANT]
> Inside the Docker container, `myna-sync-server` must continue listening on `0.0.0.0:8080` so Docker port-forwarding and sibling containers on `myna-sync-net` work. Host-level exposure is controlled by Docker Compose's port mapping (`${LISTEN_HOST:-127.0.0.1}:${PORT:-8080}:8080`), while a new `LISTEN_ADDR` / `BIND_HOST` env var in `main.go` also lets bare-metal/dev runs bind `127.0.0.1:8080` directly.

---

## Proposed Changes

### Phase 1: `LocalBlobStore` Production Hardening

#### 1. Metadata-Cached ETags in [`local_blob.go`](../../myna-sync-server/internal/storage/local_blob.go)
- Extend `localBlobMeta` in [`local_blob.go`](../../myna-sync-server/internal/storage/local_blob.go#L23-L26) with optional cache fields:
  ```go
  type localBlobMeta struct {
      ContentType   string            `json:"content_type"`
      Metadata      map[string]string `json:"metadata,omitempty"`
      ETag          string            `json:"etag,omitempty"`
      Size          int64             `json:"size,omitempty"`
      MTimeUnixNano int64             `json:"mtime_unix_nano,omitempty"`
  }
  ```
- In `Put` and `CompleteChunkedUpload`: `stat` the renamed target file *before* writing `.meta.json` (or record `statInfo.Size()` and `statInfo.ModTime().UnixNano()` alongside the already-computed MD5 `ETag`) so `.meta.json` captures an exact `(ETag, Size, MTimeUnixNano)` fingerprint in a single pass.
- In `buildBlobInfo` and `Get`: read `.meta.json` first; if `meta.ETag != ""` and `meta.Size == info.Size()` and `meta.MTimeUnixNano == info.ModTime().UnixNano()`, reuse `meta.ETag` without reading and hashing the file body. If `.meta.json` is legacy/missing those fields or if the file was modified out-of-band on disk (e.g., restored from backup), fall back to `computeFileMD5ETag` so correctness is always preserved.

#### 2. Abandoned Chunked-Upload Reaper in [`local_blob.go`](../../myna-sync-server/internal/storage/local_blob.go)
- Add `CleanupStaleUploads(ctx context.Context, maxAge time.Duration) (int, error)` on `LocalBlobStore`:
  - Scans `<baseDir>/_uploads/chunks/<uploadId>`.
  - Computes the most recent modification timestamp across the `<uploadId>` directory and any part files inside it (so an active multi-part upload currently receiving chunks is never evicted prematurely).
  - Removes `<uploadId>` directories whose latest activity is older than `maxAge` (ignoring `.tmp-*` races safely under lock or per-dir check).
- Add a helper background loop in [`main.go`](../../myna-sync-server/main.go) when `store` is `*storage.LocalBlobStore`:
  - Controlled by `LOCAL_UPLOAD_CLEANUP_TTL` (default `24h`, matching `uploadTokenTTL` in [`router.go`](../../myna-sync-server/internal/api/router.go#L24)) and sweep interval `1h` (plus an immediate sweep on server startup).

---

### Phase 2: Internet-Facing HTTP Hardening & Observability

#### 1. Client IP Resolution, Privacy-Safe Logging & Failed-Auth Rate Limiter (`myna-sync-server/internal/api/`)
- Create `myna-sync-server/internal/api/middleware.go` (plus unit tests in `middleware_test.go`) keeping `NewRouter(store, authenticator, uploadSecret)` backwards-compatible via optional `RouterOption`s (`NewRouter(store, authenticator, uploadSecret, opts ...RouterOption)`):
  - **Trusted-Proxy Client IP Extraction (`WithTrustProxyHeaders(bool)`)**:
    - Disabled (`false`) by default for direct untrusted exposure; enabled (`TRUST_PROXY_HEADERS=true`) in local tunnel deployments where `LISTEN_HOST=127.0.0.1` guarantees traffic arrives only through the local tunnel/reverse proxy.
    - When enabled, resolves client IP in priority order: `CF-Connecting-IP` → first valid IP in `X-Forwarded-For` → `X-Real-IP` → `net.SplitHostPort(r.RemoteAddr)`.
  - **Per-IP Failed-Authentication Rate Limiter (`WithAuthFailureRateLimit(ratePerMin int, burst int)`)**:
    - Tracks failed `/v1/*` authentication responses (`401 Unauthorized`) per resolved client IP using a lightweight in-memory token bucket with periodic eviction of idle IP entries (bounded memory, zero external dependencies).
    - **Crucial tunnel-safety property**: check the IP cooldown before/during auth, and *only consume tokens on failed authentication* (`401`). Valid Bearer tokens are never penalized during normal high-concurrency vault syncs (e.g., uploading 50 notes in parallel). When an IP exhausts its failure budget (default: `AUTH_FAIL_RATE_PER_MIN=20`, `AUTH_FAIL_BURST=30`; `0` disables), return `429 Too Many Requests` (`{"code":"rate_limited","message":"too many failed authentication attempts"}`) with `Retry-After`.
  - **Privacy-Preserving Structured Access & Auth-Failure Logging (`WithAccessLogger(*log.Logger)`)**:
    - Logs method, route/path **without raw `?key=` query values** (preventing private Obsidian note titles/paths from leaking into container logs), HTTP status, latency, response bytes, resolved client IP, and either `user=<userId>` or `auth_err=<reason>`.
    - Suppresses noisy `GET /_health` `200` probe logs by default (or logs non-200 health failures only) so 30-second Docker healthchecks do not flood home-server disk logs.

#### 2. Server Timeouts, Bind Address & Built-In Healthcheck CLI in [`main.go`](../../myna-sync-server/main.go)
- Support `BIND_HOST` (default `""` for all interfaces `:8080`, preserving Cloud Run and in-container behavior; settable to `127.0.0.1` for bare-metal local runs) combined with `PORT` (default `8080`) via `net.JoinHostPort(bindHost, port)`.
- Configure `http.Server` timeouts in [`main.go`](../../myna-sync-server/main.go#L62-L66):
  - `ReadHeaderTimeout: 10 * time.Second`
  - `ReadTimeout: 5 * time.Minute` (accommodates 5 MB upload chunks on slow mobile uplinks while bounding stalled connections, matching Cloud Run's 300s timeout)
  - `WriteTimeout: 5 * time.Minute` (accommodates streaming downloads)
  - `IdleTimeout: 120 * time.Second` (keeps persistent tunnel connections warm without leaking sockets)
- Add `myna-sync-server healthcheck` CLI subcommand in [`main.go`](../../myna-sync-server/main.go#L25):
  - Performs an HTTP `GET http://127.0.0.1:${PORT}/_health` with a 3-second timeout and exits `0` on `200 OK` (or `1` otherwise), enabling zero-dependency Docker `HEALTHCHECK` probes.
- Wire new environment variables (`TRUST_PROXY_HEADERS`, `AUTH_FAIL_RATE_PER_MIN`, `AUTH_FAIL_BURST`, `LOG_HEALTHCHECKS`, `LOCAL_UPLOAD_CLEANUP_TTL`, `BIND_HOST`) with safe defaults.

---

### Phase 3: Container Hardening ([`Dockerfile`](../../myna-sync-server/Dockerfile))

Update [`myna-sync-server/Dockerfile`](../../myna-sync-server/Dockerfile) so the single image works cleanly on **both** GCP Cloud Run and local Docker Compose:
- Create an unprivileged `myna` group/user (`1000:1000`) and `/data` directory (`chown 1000:1000 /data`).
- Switch runtime user to `USER 1000:1000` (overridable via `user: "${MYNA_UID}:${MYNA_GID}"` in `docker-compose.yml`).
- Add `HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["/app/myna-sync-server", "healthcheck"]`.
- Add `myna-sync-server/.dockerignore` (excluding `data/`, `.git/`, test artifacts, and `deploy/local/.env` so local `docker compose build` never copies local secrets or gigabytes of vault data into the build context!).

> [!TIP]
> Adding `.dockerignore` is especially critical when `LOCAL_DATA_DIR` defaults to `./data` or `../../data` inside the repo: without `.dockerignore`, every `docker compose up -d --build` upgrade could try to send existing vault data to the Docker build daemon or accidentally bake `.env` files into image layers.

---

### Phase 4: Deployment Directory Reorganization & Local Tooling

#### 1. Reorganize `myna-sync-server/deploy/`
- Move existing GCP deployment files into `myna-sync-server/deploy/gcp/`:
  - `deploy/deploy.sh` → `deploy/gcp/deploy.sh` *(update `SERVER_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"` on line 16 so `gcloud builds submit "${SERVER_DIR}"` still resolves `myna-sync-server/` accurately)*
  - `deploy/service.yaml` → `deploy/gcp/service.yaml`
  - `deploy/README.md` → `deploy/gcp/README.md` *(update `./verify_e2e.sh` reference to `../verify_e2e.sh`)*
- Keep `myna-sync-server/deploy/verify_e2e.sh` as the shared protocol smoke-test script at `deploy/verify_e2e.sh`.
- Create a concise index `myna-sync-server/deploy/README.md` linking to `./gcp/`, `./local/`, and `./verify_e2e.sh`.

#### 2. Add Local Deployment Stack (`myna-sync-server/deploy/local/`)
- **`myna-sync-server/deploy/local/docker-compose.yml`**:
  - Builds `context: ../..` (`myna-sync-server/Dockerfile`), image `myna-sync-server:local`.
  - `restart: unless-stopped`, `user: "${MYNA_UID:-1000}:${MYNA_GID:-1000}"`.
  - Ports: `"${LISTEN_HOST:-127.0.0.1}:${PORT:-8080}:8080"`.
  - Volumes: `"${LOCAL_DATA_DIR:-./data}:/data"`.
  - Environment loaded from `.env` (`STORAGE_BACKEND=local`, `LOCAL_STORAGE_DIR=/data`, `MYNA_AUTH_SECRET`, `MYNA_UPLOAD_SECRET`, `TRUST_PROXY_HEADERS=${TRUST_PROXY_HEADERS:-true}`, rate-limit knobs).
  - Security hardening options: `read_only: true` root filesystem (since only `/data` needs writes!), `security_opt: ["no-new-privileges:true"]`, and bounded JSON file log rotation (`max-size: "10m"`, `max-file: "3"`) so home-server SD cards/SSDs never fill up with Docker logs.
  - Explicit named bridge network `myna-sync-net` (`name: myna-sync-net`) for zero-friction containerized tunnel attachment.
- **`myna-sync-server/deploy/local/.env.example`**:
  - Documented configuration template covering bind host/port, host UID/GID, `LOCAL_DATA_DIR`, secrets, and proxy/rate-limit settings.
- **`myna-sync-server/deploy/local/.gitignore`**:
  - Ignores `.env` and `data/` so secrets and local vault data inside `deploy/local/` can never be committed accidentally.
- **`myna-sync-server/deploy/local/manage.sh`**:
  - Idempotent POSIX/bash operator CLI supporting:
    - `./manage.sh init`: creates `.env` from `.env.example` if missing, auto-populates empty/placeholder `MYNA_AUTH_SECRET` and `MYNA_UPLOAD_SECRET` via `openssl rand -hex 32`, auto-detects host `id -u` / `id -g` for `MYNA_UID` / `MYNA_GID`, sets `chmod 600 .env`, and creates `LOCAL_DATA_DIR` with matching ownership.
    - `./manage.sh up` / `down` / `restart` / `status` / `logs`: wraps `docker compose` (supporting upgrades via `./manage.sh up --build`).
    - `./manage.sh token mint --user <id> [--max-file-mb N] [--ttl DUR]` and `./manage.sh token revoke --jti <id>`: runs `/app/myna-sync-server token ...` inside the container via `docker compose exec -T` (no Go required on host).
    - `./manage.sh verify [endpoint_url]`: mints an ephemeral `--ttl 5m` token via the running container and runs `../verify_e2e.sh` against `http://127.0.0.1:${PORT}` by default, or against a user-supplied public tunnel URL (e.g., `./manage.sh verify https://sync.example.com`) once their tunnel is connected.
- **`myna-sync-server/deploy/local/README.md`**:
  - Quickstart cheat sheet pointing to `docs/local-deployment-guide.md` for full details.

---

### Phase 5: Documentation & Cross-References

1. **Create `docs/local-deployment-guide.md`** (matching the structure and human+agent clarity of [`docs/gcp-deployment-guide.md`](../gcp-deployment-guide.md)):
   - Architecture overview & threat model for home-network + public tunnel hosting.
   - Prerequisites (`docker` + `docker compose`, `openssl`, `curl`) and pre-flight checks.
   - Step-by-step quickstart (`./manage.sh init` → `./manage.sh up` → `./manage.sh verify`).
   - **Connecting a Tunnel Service (Integration Reference)**:
     - How to point a tunnel service (Cloudflare Tunnel, Tailscale Funnel, Nginx/Caddy reverse proxy) at the server for all 3 topologies (host daemon on `127.0.0.1:8080`, containerized daemon on `myna-sync-net` → `http://myna-sync-server:8080`, separate LAN box with `LISTEN_HOST=0.0.0.0`).
     - **Tunnel Configuration Checklist & Pitfalls**:
       - *Zero-Trust / Cloudflare Access login gates*: why browser-oriented HTML/OIDC interstitials on `/v1/*` break Obsidian `requestUrl` Bearer requests unless bypassed (relying on Myna's HMAC Bearer auth).
       - *Edge caching*: ensure caching rules do not cache `/v1/*` dynamic JSON/object responses.
       - *Forwarded IP headers*: how `TRUST_PROXY_HEADERS=true` works with `CF-Connecting-IP` / `X-Forwarded-For` and why `LISTEN_HOST` must stay `127.0.0.1` (or firewalled to the proxy IP) whenever `TRUST_PROXY_HEADERS=true`.
       - *Post-tunnel verification*: running `./manage.sh verify https://sync.yourdomain.com` before configuring Obsidian.
   - **Host Backups & Restore Runbook**: how to back up `LOCAL_DATA_DIR` cleanly (`restic`, `rsync`, Time Machine, NAS snapshots) and what `.meta.json` sidecars represent.
   - **Day-2 Operations**: minting/revoking tokens, rotating secrets, upgrading the server (`git pull && ./manage.sh up`), viewing logs, troubleshooting table, and agent execution checklist.
2. **Update Existing Documentation**:
   - Update `deploy/` paths in [`docs/gcp-deployment-guide.md`](../gcp-deployment-guide.md) (`myna-sync-server/deploy/...` → `myna-sync-server/deploy/gcp/...` and `../verify_e2e.sh`).
   - Update [`myna-sync-server/README.md`](../../myna-sync-server/README.md) with the new environment variables, a **Local Home-Network Deployment (Docker Compose + Tunnel)** section, and updated `deploy/gcp/` links.

---

## Verification Plan

1. **Go Unit & Integration Tests (`myna-sync-server`)**:
   - Add unit tests in `internal/storage/blobstore_test.go` (or `local_blob_test.go`) verifying:
     - `.meta.json` ETag cache hits skip full-file reads while out-of-band file modifications invalidate the cached ETag and recompute MD5 accurately.
     - `CleanupStaleUploads` deletes stale `_uploads/chunks/<id>` directories older than `maxAge` while leaving recent/active chunk directories and vault blobs untouched.
   - Add unit/integration tests in `internal/api/middleware_test.go` verifying:
     - Trusted-proxy IP extraction (`CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`) vs untrusted `RemoteAddr` fallback.
     - Per-IP failed-auth rate limiting returns `429` after exceeding burst on `401` responses, does **not** throttle valid authenticated requests, and isolates distinct forwarded client IPs behind a shared tunnel proxy IP.
     - Access logs omit raw `?key=` vault note paths.
   - Run `cd myna-sync-server && go vet ./... && go test -race -count=1 ./...`.
2. **Container & End-to-End Smoke Verification**:
   - Run `go build -o myna-sync-server .` and test `./myna-sync-server healthcheck`.
   - If Docker daemon is active locally, exercise `deploy/local/manage.sh init`, `up`, `status` (verifying `healthy` container state, `read_only` rootfs compatibility, and non-root file ownership in `data/`), `token mint`, `verify`, `token revoke`, and `down`.
   - Validate shell scripts (`deploy/gcp/deploy.sh`, `deploy/verify_e2e.sh`, `deploy/local/manage.sh`) with `bash -n`.
