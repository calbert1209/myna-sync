# s3-gateway

Lightweight, S3-compatible Go gateway service for **remotely-save** and **remotely-sync** Obsidian vault synchronization, backed by local disk (development/testing) or Google Cloud Storage (production on GCP Cloud Run).

---

## Features
- **S3 REST API**: `HeadBucket`, `ListObjectsV2` (pagination + prefix), `HeadObject`, `GetObject`, `PutObject` (including 0-byte folder markers), `DeleteObject`, and 4-part Multipart Uploads (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`).
- **AWS SigV4 Authentication**: Full `AWS4-HMAC-SHA256` signature verification with `±15m` clock-skew validation.
- **Metadata Preservation**: Preserves `x-amz-meta-mtime`, `x-amz-meta-ctime`, and `x-amz-meta-modification_time` for millisecond-accurate Obsidian sync.
- **Cloud Run Ready**: Unauthenticated `/healthz` probe, graceful `SIGTERM` shutdown, streaming GCS uploads & `Compose` multipart assembly, and multi-stage `Dockerfile`.

---

## Local Development & Testing

### Run Locally (`STORAGE_BACKEND=local`)
```bash
cd s3-gateway
export STORAGE_BACKEND=local
export LOCAL_STORAGE_DIR=./data
export S3_ACCESS_KEY_ID=test-access-key
export S3_SECRET_ACCESS_KEY=test-secret-key
go run .
```

### Run Automated Tests
```bash
cd s3-gateway
go vet ./...
go test -v -count=1 ./...
```

---

## GCP Cloud Run Deployment

See [`deploy/README.md`](./deploy/README.md) for full instructions. Quick deploy:
```bash
cd s3-gateway/deploy
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export BUCKET_NAME="your-obsidian-vault-bucket"
export S3_ACCESS_KEY_ID="your-access-key"
export S3_SECRET_ACCESS_KEY="your-secret-key"
./deploy.sh
```

### Live Endpoint Smoke Test
```bash
export S3_ENDPOINT="https://s3-gateway-xxxx.a.run.app"
export S3_BUCKET="your-obsidian-vault-bucket"
export S3_ACCESS_KEY_ID="your-access-key"
export S3_SECRET_ACCESS_KEY="your-secret-key"
./deploy/verify_e2e.sh
```

---

## Obsidian Plugin Verification Runbook

Configure **remotely-save** or **remotely-sync** in a test Obsidian vault:
1. **Service**: Amazon S3 / S3-compatible
2. **Endpoint**: Your Cloud Run HTTPS URL (e.g., `https://s3-gateway-xxxx.a.run.app`) or `http://localhost:8080`
3. **Region**: `us-central1` (matching `AWS_REGION` if configured)
4. **Access Key ID / Secret Access Key**: Matches `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`
5. **Bucket Name**: Your `GCS_BUCKET_NAME`
6. **URL Style**: Enable **Force Path Style** (`forcePathStyle: true`)
7. **Verify**:
   - Run **Check Connectivity** in plugin settings (`checkConnectCommonOps` creates/overwrites/downloads/deletes test folder & file).
   - Create, edit, and delete a markdown note, run **Sync**, and verify changes persist across devices/vaults.
