# myna-sync-server

Lightweight, cloud-agnostic Go sync gateway for **Myna-Sync** (`myna-sync-plugin`), backed by pluggable `BlobStore` storage (`local`, Google Cloud Storage, or AWS S3 / S3-compatible object stores).

---

## Features
- **`/v1` Sync HTTP/JSON & Binary API**:
  - `GET /_health`: Unauthenticated health probe (`200 {"status":"ok"}`).
  - `GET /v1/me`: Authenticated user profile and per-token max file size (`userId`, `maxFileMB`).
  - `GET /v1/vaults` & `POST /v1/vaults`: Per-tenant vault listing and creation under `tenants/<userId>/vaults/<vaultId>/`.
  - `GET /v1/vaults/{vaultId}/objects`, `HEAD /v1/vaults/{vaultId}/objects?key=...`, `GET/PUT /v1/vaults/{vaultId}/objects/content?key=...`, `DELETE /v1/vaults/{vaultId}/objects?key=...`: Paginated object listings, HTTP `Range` partial downloads (`206`), streaming uploads, and idempotent deletes.
  - Chunked uploads (`POST /v1/vaults/{vaultId}/uploads` → `PUT .../parts/{partNumber}` → `POST .../complete` / `DELETE ...`): Stateless HMAC-sealed `uploadId` tokens with backend assembly (`Compose` on GCS, Multipart on S3, file append on local disk).
- **Stateless Bearer Authentication & Revocation**: HMAC-SHA256 signed tokens (`Authorization: Bearer <token>`) with `token mint` / `token revoke` CLI commands and TTL-cached revocation checks via `_system/revoked.json`.
- **Timestamp & Metadata Preservation**: Preserves `X-Myna-Mtime-Cli` and `X-Myna-Ctime-Cli` alongside `mtimeSvr` for millisecond-accurate Obsidian sync.
- **HTTP & Tunnel Hardening**: Graceful `SIGTERM`/`SIGINT` shutdown, `http.Server` timeouts, non-root `Dockerfile` (`ENV LOCAL_STORAGE_DIR=/data`, built-in `healthcheck` CLI probe), opt-in trusted proxy IP extraction, failed-auth rate limiting, privacy-safe access logs, and `256Mi`-friendly streaming I/O.

---

## Environment Variables

### Core, Auth & Hardening
| Variable | Default | Description |
| :--- | :--- | :--- |
| `BIND_HOST` | *(empty — all interfaces)* | Optional bind host (e.g., `127.0.0.1` for bare-metal local runs) |
| `PORT` | `8080` | HTTP listen port |
| `STORAGE_BACKEND` | `local` | `BlobStore` driver: `local`, `gcs`, or `s3` |
| `MYNA_AUTH_SECRET` | *(required)* | HMAC-SHA256 secret used to sign and verify Bearer tokens |
| `MYNA_UPLOAD_SECRET` | *(falls back / recommended)* | HMAC-SHA256 secret used to seal stateless chunked `uploadId` tokens |
| `TRUST_PROXY_HEADERS` | `false` | Extract client IP from `CF-Connecting-IP`, `X-Forwarded-For`, or `X-Real-IP` |
| `AUTH_FAIL_RATE_PER_MIN` | `20` | Failed-auth (`401`) token bucket refill rate per minute per IP (`0` disables) |
| `AUTH_FAIL_BURST` | `30` | Failed-auth burst allowance per IP before returning `429` |
| `LOG_HEALTHCHECKS` | `false` | Log successful `200 OK` `GET /_health` probes |

### Storage Backends
- **`STORAGE_BACKEND=local`**:
  - `LOCAL_STORAGE_DIR` (default `./data` on bare metal; `/data` inside the container image)
  - `LOCAL_UPLOAD_CLEANUP_TTL` (default `24h`; purges stale `_uploads/chunks/<id>` dirs, `0` disables)
- **`STORAGE_BACKEND=gcs`**:
  - `GCS_BUCKET_NAME` (required; authenticates via Application Default Credentials / Workload Identity)
- **`STORAGE_BACKEND=s3`** (AWS S3, Cloudflare R2, Backblaze B2, MinIO):
  - `S3_BUCKET` (required)
  - `S3_REGION` (default `us-east-1`)
  - `S3_ENDPOINT` (optional custom endpoint URL for R2/B2/MinIO)
  - `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` (optional static credentials; otherwise uses default AWS SDK credential chain)
  - `S3_FORCE_PATH_STYLE` (`true` for MinIO / path-style endpoints)

---

## Local Development & Testing

### Run Locally (`STORAGE_BACKEND=local`)
```bash
cd myna-sync-server
export STORAGE_BACKEND=local
export LOCAL_STORAGE_DIR=./data
export MYNA_AUTH_SECRET="dev-auth-secret-change-me"
export MYNA_UPLOAD_SECRET="dev-upload-secret-change-me"
go run -tags localonly .
```
*(Pass `-tags localonly`—or `BUILD_TAGS=localonly` in Docker builds—for a fast, Go-stdlib-only build without GCS/S3 SDK dependencies. Omit `-tags localonly` when using `STORAGE_BACKEND=gcs` or `s3`.)*

### Run Locally (`STORAGE_BACKEND=gcs`)
```bash
cd myna-sync-server
export STORAGE_BACKEND=gcs
export GCS_BUCKET_NAME="your-obsidian-vault-bucket"
export MYNA_AUTH_SECRET="dev-auth-secret-change-me"
export MYNA_UPLOAD_SECRET="dev-upload-secret-change-me"
go run .
```

### Run Locally (`STORAGE_BACKEND=s3`)
```bash
cd myna-sync-server
export STORAGE_BACKEND=s3
export S3_BUCKET="your-s3-bucket"
export S3_REGION="us-east-1"
export S3_ENDPOINT="http://localhost:9000"
export S3_ACCESS_KEY_ID="minioadmin"
export S3_SECRET_ACCESS_KEY="minioadmin"
export S3_FORCE_PATH_STYLE=true
export MYNA_AUTH_SECRET="dev-auth-secret-change-me"
export MYNA_UPLOAD_SECRET="dev-upload-secret-change-me"
go run .
```

### Token Management (`token mint` / `token inspect` / `token revoke`)
Mint a Bearer token for a user (prints `<token>\n` to stdout):
```bash
cd myna-sync-server
export MYNA_AUTH_SECRET="your-auth-secret"

# Long-lived token (no expiry)
go run . token mint --user alice

# Optional per-token max file size (MB) and expiration TTL
go run . token mint --user alice --max-file-mb 100 --ttl 720h
```

Inspect a token's claims (`userId`, `jti`, `issuedAt`, `expiresAt`, `maxFileMB`) and verify its HMAC signature (when `MYNA_AUTH_SECRET` is set; pass `--no-verify` to skip verification):
```bash
go run . token inspect --token <token>
# or positional:
go run . token inspect <token> --no-verify
```

Revoke a token by its `jti` claim or directly by `--token` (updates `_system/revoked.json` in the configured `STORAGE_BACKEND`):
```bash
cd myna-sync-server
export STORAGE_BACKEND=local
export LOCAL_STORAGE_DIR=./data
go run . token revoke --token <token>
# or by jti:
go run . token revoke --jti <token-id>
```
*(With a built binary `./myna-sync-server`, replace `go run .` with `./myna-sync-server`.)*

### Run Automated Tests
```bash
cd myna-sync-server
go vet ./...
go test -v -count=1 ./...

# Verify stdlib-only localonly build & tests
go vet -tags localonly ./...
go test -tags localonly -v -count=1 ./...
```

---

## Local Home-Network Deployment (Docker Compose + Tunnel)

Self-host `myna-sync-server` on a home server, Raspberry Pi, or NAS and expose it externally via Cloudflare Tunnel, Tailscale Funnel, or a reverse proxy. See [`docs/local-deployment-guide.md`](../docs/local-deployment-guide.md) and [`deploy/local/README.md`](./deploy/local/README.md). Quickstart:

```bash
cd myna-sync-server/deploy/local
./manage.sh init
./manage.sh up
./manage.sh verify
./manage.sh token mint --user alice
```

---

## GCP Cloud Run Deployment

See [`deploy/gcp/README.md`](./deploy/gcp/README.md) and [`docs/gcp-deployment-guide.md`](../docs/gcp-deployment-guide.md) for full instructions. Quick deploy:
```bash
cd myna-sync-server/deploy/gcp
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export BUCKET_NAME="your-obsidian-vault-bucket"
# Optional: omit to auto-generate strong hex secrets in GCP Secret Manager
export MYNA_AUTH_SECRET="$(openssl rand -hex 32)"
export MYNA_UPLOAD_SECRET="$(openssl rand -hex 32)"
./deploy.sh
```

### Live Endpoint Smoke Test
```bash
export MYNA_ENDPOINT="https://myna-sync-server-xxxx.a.run.app"
export MYNA_TOKEN="ms1...." # or set MYNA_AUTH_SECRET to auto-mint an e2e-test token
./deploy/verify_e2e.sh
```

---

## Obsidian Plugin (`myna-sync-plugin`) Verification Runbook

Configure **Myna-Sync** (`myna-sync-plugin`) in a test Obsidian vault:
1. **Endpoint URL**: Your Cloud Run HTTPS URL (e.g., `https://myna-sync-server-xxxx.a.run.app`) or `http://localhost:8080`
2. **Bearer Token**: Token printed by `myna-sync-server token mint --user <userId>`
3. **Vault ID**: Auto-selected/created (`default`) or chosen in plugin settings
4. **Verify**:
   - Run **Check Connectivity** in plugin settings (`/v1/me` + `/v1/vaults` check).
   - Create, edit, and delete a markdown note, run **Sync**, and verify changes persist across devices/vaults.
