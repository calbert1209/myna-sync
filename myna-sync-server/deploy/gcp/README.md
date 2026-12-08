# Cloud Run Deployment Guide (`myna-sync-server`)

## Prerequisites
- [Google Cloud SDK (`gcloud`)](https://cloud.google.com/sdk/docs/install) authenticated (`gcloud auth login`).
- Billing enabled on your target GCP project.
- Required APIs (enabled automatically by `deploy.sh`):
  - `run.googleapis.com`
  - `storage.googleapis.com`
  - `secretmanager.googleapis.com`
  - `cloudbuild.googleapis.com`

## Quick Deploy
```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export BUCKET_NAME="your-obsidian-vault-bucket"

# Optional: if omitted and no enabled secret version exists yet,
# deploy.sh auto-generates 32-byte hex secrets via `openssl rand -hex 32`.
# export MYNA_AUTH_SECRET="$(openssl rand -hex 32)"
# export MYNA_UPLOAD_SECRET="$(openssl rand -hex 32)"

chmod +x ./deploy.sh
./deploy.sh
```

## Bucket Versioning & Lifecycle Policy
`deploy.sh` configures `gs://<BUCKET_NAME>` with:
- **Object Versioning** (`--versioning` enabled) so overwrites and accidental deletes are recoverable.
- **30-day noncurrent version TTL**: noncurrent object versions are automatically deleted 30 days after becoming noncurrent (`daysSinceNoncurrentTime: 30`).
- **24-hour `_uploads/` cleanup**: temporary chunked upload staging objects under `_uploads/` expire after 1 day (`age: 1`, `matchesPrefix: ["_uploads/"]`).

## Minting & Revoking User Tokens
Fetch the signing secret from Secret Manager and mint a Bearer token for a user:
```bash
export MYNA_AUTH_SECRET="$(gcloud secrets versions access latest --secret=myna-auth-secret)"
cd ../..
go run . token mint --user alice
```

To revoke an existing token ID (`jti`) against the production GCS bucket:
```bash
cd ../..
STORAGE_BACKEND=gcs GCS_BUCKET_NAME="${BUCKET_NAME}" go run . token revoke --jti <token-id>
```

## Security Model
- **Workload Identity**: Cloud Run runs under a dedicated Service Account (`myna-sync-server-sa@<PROJECT_ID>.iam.gserviceaccount.com`) granted `roles/storage.objectAdmin` and `roles/storage.legacyBucketReader` scoped exclusively to `gs://<BUCKET_NAME>`.
- **Secret Manager**: `MYNA_AUTH_SECRET` (`myna-auth-secret`) and `MYNA_UPLOAD_SECRET` (`myna-upload-secret`) are stored in GCP Secret Manager and injected into Cloud Run at runtime.
- **Unauthenticated Cloud Run Ingress**: `--allow-unauthenticated` lets Obsidian clients reach the endpoint over HTTPS; all `/v1/*` requests require a valid `Authorization: Bearer <token>` verified by `myna-sync-server` (while `/_health` remains open for Cloud Run probes).

## Declarative Knative Spec
If you prefer declarative `gcloud run services replace`, fill in the placeholders in [`service.yaml`](./service.yaml) and run:
```bash
gcloud run services replace service.yaml --region="${REGION}"
```

## Live Endpoint Smoke Test & Plugin Setup
Run the `/v1` curl smoke test against the deployed Cloud Run URL:
```bash
export MYNA_ENDPOINT="https://myna-sync-server-xxxx.a.run.app"
export MYNA_TOKEN="$(MYNA_AUTH_SECRET="$(gcloud secrets versions access latest --secret=myna-auth-secret)" go run ../.. token mint --user e2e-test)"
../verify_e2e.sh
```

Then configure **Myna-Sync** (`myna-sync-plugin`) in Obsidian with:
- **Endpoint URL**: your Cloud Run service URL (`MYNA_ENDPOINT`)
- **Bearer Token**: a user token minted via `token mint --user <userId>`
- **Vault ID**: auto-selected (`default`) or selected/created in plugin settings
