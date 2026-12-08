# `myna-sync-server` GCP Deployment Guide

This guide walks a **human operator** or **AI coding agent** through deploying `myna-sync-server` to Google Cloud Platform (GCP) using **Cloud Run**, **Google Cloud Storage (GCS)**, **Secret Manager**, and **Cloud Build**, followed by end-to-end verification and day-2 operations.

---

## 1. Architecture Overview

| Component | GCP Service | Configuration |
| :--- | :--- | :--- |
| **Compute** | Cloud Run (Managed) | `myna-sync-server`, port `8080`, `256Mi` memory, `1` vCPU, `0–5` instances, `300s` timeout, concurrency `80` |
| **Object Storage** | Cloud Storage (GCS) | Uniform bucket-level access, Object Versioning enabled, 30-day noncurrent version TTL, 1-day `_uploads/` cleanup |
| **Secrets** | Secret Manager | `myna-auth-secret` (`MYNA_AUTH_SECRET`) and `myna-upload-secret` (`MYNA_UPLOAD_SECRET`) |
| **Identity** | IAM Service Account | `<SERVICE_ACCOUNT_NAME>@<PROJECT_ID>.iam.gserviceaccount.com` (default: `myna-sync-server-sa`) |
| **Image Build** | Cloud Build | Builds [`myna-sync-server/Dockerfile`](../myna-sync-server/Dockerfile) (`golang:1.22-alpine` → `alpine:latest`) |

### Security Model
- **Workload Identity**: Cloud Run runs as the dedicated service account with `roles/storage.objectAdmin` and `roles/storage.legacyBucketReader` scoped to `gs://<BUCKET_NAME>`, plus `roles/secretmanager.secretAccessor` on the two secrets.
- **Ingress & Auth**: Cloud Run is deployed with `--allow-unauthenticated` so Obsidian clients can reach it over HTTPS. All `/v1/*` endpoints enforce HMAC-SHA256 Bearer token verification (`Authorization: Bearer <token>`); only `GET /_health` is unauthenticated for Cloud Run health probes.

---

## 2. Prerequisites & Pre-Flight Checks

Ensure the following before starting:
1. **Google Cloud SDK (`gcloud`)** installed and authenticated.
2. **Target GCP Project** with **Billing enabled**.
3. **Local tools** (for verification & token minting): `curl`, `openssl`, and `go` (Go 1.22+ per `myna-sync-server/go.mod`) or a built `myna-sync-server` binary.
4. **IAM Permissions** for the deploying principal (human or CI/agent): permissions to enable APIs, create/update GCS buckets, create service accounts and IAM bindings, manage Secret Manager secrets, submit Cloud Build jobs, and deploy Cloud Run services.

### Pre-Flight Verification Commands
Run these checks first (agents should stop and ask the user if authentication or billing is missing):

```bash
# 1. Verify active gcloud account
gcloud auth list --filter=status:ACTIVE --format="value(account)"

# 2. Verify target project exists and is accessible
export PROJECT_ID="your-gcp-project-id"
gcloud projects describe "${PROJECT_ID}" --format="value(projectId)"

# 3. Verify billing is enabled on the project
gcloud billing projects describe "${PROJECT_ID}" --format="value(billingEnabled)"

# 4. Run server unit tests before deploying
cd myna-sync-server
go vet ./...
go test ./...
```

---

## 3. Configuration Variables

Set these environment variables in your shell session before running either the automated script or manual commands:

```bash
export PROJECT_ID="your-gcp-project-id"          # Required
export BUCKET_NAME="your-obsidian-vault-bucket"  # Required (globally unique GCS bucket name)
export REGION="us-central1"                      # Optional (default: us-central1)
export SERVICE_NAME="myna-sync-server"           # Optional (default: myna-sync-server)
export SERVICE_ACCOUNT_NAME="myna-sync-server-sa" # Optional (default: myna-sync-server-sa)

# Optional: Provide explicit 32-byte hex secrets.
# If omitted when using deploy.sh and no enabled secret version exists yet,
# deploy.sh auto-generates them with `openssl rand -hex 32`.
# export MYNA_AUTH_SECRET="$(openssl rand -hex 32)"
# export MYNA_UPLOAD_SECRET="$(openssl rand -hex 32)"
```

> [!CAUTION]
> Never commit `MYNA_AUTH_SECRET`, `MYNA_UPLOAD_SECRET`, or minted Bearer tokens to git, and avoid echoing raw secret values into terminal logs.

---

## 4. Deployment Options

Choose **one** of the following paths:
- **Option A (Recommended)**: Run [`myna-sync-server/deploy/gcp/deploy.sh`](../myna-sync-server/deploy/gcp/deploy.sh) for a fully automated, idempotent setup.
- **Option B**: Execute the step-by-step manual `gcloud` commands (useful when customizing Artifact Registry, VPC, or debugging individual steps).
- **Option C**: Use the declarative Knative manifest [`myna-sync-server/deploy/gcp/service.yaml`](../myna-sync-server/deploy/gcp/service.yaml) after provisioning infrastructure.

---

### Option A: Automated Deployment (`deploy.sh`)

[`deploy.sh`](../myna-sync-server/deploy/gcp/deploy.sh) enables the required APIs, creates/configures the GCS bucket with versioning and lifecycle rules, creates the service account and IAM bindings, provisions Secret Manager secrets, builds the Docker image via Cloud Build, and deploys to Cloud Run.

```bash
cd myna-sync-server/deploy/gcp
chmod +x ./deploy.sh
./deploy.sh
```

At completion, `deploy.sh` prints:
```text
==> Deployment complete!
    Service URL: https://myna-sync-server-xxxxxxxxxx-uc.a.run.app
```

Capture the URL for verification:
```bash
export MYNA_ENDPOINT="$(gcloud run services describe "${SERVICE_NAME:-myna-sync-server}" \
  --region="${REGION:-us-central1}" \
  --format='value(status.url)')"
```

---

### Option B: Step-by-Step Manual Deployment

#### Step 1: Set Project & Enable Required APIs
```bash
gcloud config set project "${PROJECT_ID}"
gcloud services enable \
  run.googleapis.com \
  storage.googleapis.com \
  secretmanager.googleapis.com \
  cloudbuild.googleapis.com
```

#### Step 2: Create & Configure the GCS Bucket
Create the bucket with uniform bucket-level access, enable Object Versioning, and apply the 30-day noncurrent version + 1-day `_uploads/` lifecycle policy:

```bash
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --location="${REGION}" \
    --uniform-bucket-level-access
fi

gcloud storage buckets update "gs://${BUCKET_NAME}" --versioning

cat > /tmp/myna-lifecycle.json <<'EOF'
{
  "rule": [
    {
      "action": { "type": "Delete" },
      "condition": { "daysSinceNoncurrentTime": 30 }
    },
    {
      "action": { "type": "Delete" },
      "condition": {
        "age": 1,
        "matchesPrefix": ["_uploads/"]
      }
    }
  ]
}
EOF

gcloud storage buckets update "gs://${BUCKET_NAME}" --lifecycle-file=/tmp/myna-lifecycle.json
rm -f /tmp/myna-lifecycle.json
```

#### Step 3: Create the Service Account & Grant Bucket IAM
```bash
export SA_EMAIL="${SERVICE_ACCOUNT_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

if ! gcloud iam service-accounts describe "${SA_EMAIL}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${SERVICE_ACCOUNT_NAME}" \
    --display-name="Myna Sync Server Cloud Run Service Account"
fi

gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin"

gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.legacyBucketReader"
```

#### Step 4: Create Secrets in Secret Manager
```bash
for SECRET_NAME in myna-auth-secret myna-upload-secret; do
  if ! gcloud secrets describe "${SECRET_NAME}" >/dev/null 2>&1; then
    gcloud secrets create "${SECRET_NAME}" --replication-policy="automatic"
  fi
  # Add a version if none exists yet
  if [[ -z "$(gcloud secrets versions list "${SECRET_NAME}" --filter='state=ENABLED' --limit=1 --format='value(name)' 2>/dev/null)" ]]; then
    openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add "${SECRET_NAME}" --data-file=-
  fi
  gcloud secrets add-iam-policy-binding "${SECRET_NAME}" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor"
done
```

#### Step 5: Build the Container Image
```bash
export IMAGE_URI="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:latest"
gcloud builds submit myna-sync-server --tag "${IMAGE_URI}"
```

#### Step 6: Deploy to Cloud Run
```bash
gcloud run deploy "${SERVICE_NAME}" \
  --image="${IMAGE_URI}" \
  --region="${REGION}" \
  --platform="managed" \
  --service-account="${SA_EMAIL}" \
  --allow-unauthenticated \
  --min-instances=0 \
  --max-instances=5 \
  --concurrency=80 \
  --timeout=300 \
  --memory=256Mi \
  --set-env-vars="STORAGE_BACKEND=gcs,GCS_BUCKET_NAME=${BUCKET_NAME}" \
  --set-secrets="MYNA_AUTH_SECRET=myna-auth-secret:latest,MYNA_UPLOAD_SECRET=myna-upload-secret:latest"
```

---

### Option C: Declarative Knative Spec (`service.yaml`)

If you already provisioned the bucket, service account, secrets, and image (Steps 1–5 above), you can deploy declaratively using [`myna-sync-server/deploy/gcp/service.yaml`](../myna-sync-server/deploy/gcp/service.yaml):

1. Replace the placeholders in `service.yaml`:
   - `REGION_PLACEHOLDER` → `${REGION}`
   - `SERVICE_ACCOUNT_EMAIL_PLACEHOLDER` → `${SA_EMAIL}`
   - `PROJECT_ID_PLACEHOLDER` → `${PROJECT_ID}`
   - `BUCKET_NAME_PLACEHOLDER` → `${BUCKET_NAME}`
2. Apply the spec:
   ```bash
   gcloud run services replace myna-sync-server/deploy/gcp/service.yaml --region="${REGION}"
   gcloud run services add-iam-policy-binding "${SERVICE_NAME}" \
     --region="${REGION}" \
     --member="allUsers" \
     --role="roles/run.invoker"
   ```

---

## 5. Post-Deployment Verification

### 5.1 Automated E2E Smoke Test (`verify_e2e.sh`)
Run [`myna-sync-server/deploy/verify_e2e.sh`](../myna-sync-server/deploy/verify_e2e.sh) against the live Cloud Run URL. It executes 10 checks covering `/_health`, unauthenticated `401` enforcement, `/v1/me`, vault creation/listing, small object `PUT`/`HEAD`/`GET`/`Range` (`206`), chunked upload (`POST /uploads` → `PUT /parts` → `POST /complete`), and `DELETE` cleanup.

```bash
export MYNA_ENDPOINT="$(gcloud run services describe "${SERVICE_NAME:-myna-sync-server}" \
  --region="${REGION:-us-central1}" \
  --format='value(status.url)')"

export MYNA_AUTH_SECRET="$(gcloud secrets versions access latest --secret=myna-auth-secret)"
cd myna-sync-server/deploy
chmod +x ./verify_e2e.sh
./verify_e2e.sh
```

Expected final output:
```text
==> All 10 /v1 E2E checks passed against https://...
```

### 5.2 Configure Obsidian (`myna-sync-plugin`)
Once `verify_e2e.sh` passes, mint a user token (see Section 6) and configure **Myna Sync** in Obsidian:
1. **Endpoint URL**: Your Cloud Run `MYNA_ENDPOINT` (e.g., `https://myna-sync-server-xxxx.a.run.app`).
2. **Bearer Token**: Token output from `token mint --user <userId>`.
3. **Vault ID**: `default` (or choose/create one in plugin settings).
4. Run **Check Connectivity** in plugin settings, then create/edit/delete a test note and run **Sync**.

---

## 6. Day-2 Operations

### Minting User Tokens
Tokens are stateless HMAC-SHA256 tokens signed with `MYNA_AUTH_SECRET`. Supported flags in `myna-sync-server/internal/auth/cli.go`:
- `--user <id>`: Required. Matches `^[a-zA-Z0-9_-]{1,64}$`.
- `--max-file-mb <int>`: Optional per-token max file size in MB (`0` = server default).
- `--ttl <duration>`: Optional lifetime (e.g., `720h`; `0` = non-expiring).

```bash
cd myna-sync-server
export MYNA_AUTH_SECRET="$(gcloud secrets versions access latest --secret=myna-auth-secret)"
go run . token mint --user alice --max-file-mb 100 --ttl 720h
```

### Revoking a Token
Revocation writes the token's `jti` claim to `_system/revoked.json` in the GCS bucket (cached by running Cloud Run instances for 30 seconds):

```bash
cd myna-sync-server
STORAGE_BACKEND=gcs GCS_BUCKET_NAME="${BUCKET_NAME}" go run . token revoke --jti <token-id>
```

### Updating & Redeploying the Server
Re-run `deploy.sh` (existing bucket, service account, and secrets are preserved), or build and deploy a new image directly:

```bash
gcloud builds submit myna-sync-server --tag "gcr.io/${PROJECT_ID}/${SERVICE_NAME}:latest"
gcloud run deploy "${SERVICE_NAME}" \
  --image="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:latest" \
  --region="${REGION}"
```

### Rotating Secrets
Add a new version to Secret Manager, then trigger a new Cloud Run revision so instances pick up `:latest`:

```bash
openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add myna-auth-secret --data-file=-
gcloud run services update "${SERVICE_NAME}" --region="${REGION}" \
  --update-secrets="MYNA_AUTH_SECRET=myna-auth-secret:latest"
```
> [!NOTE]
> Rotating `myna-auth-secret` invalidates all previously minted Bearer tokens. Clients will need newly minted tokens.

### Viewing Logs
```bash
gcloud run services logs read "${SERVICE_NAME}" --region="${REGION}" --limit=50
```

---

## 7. Agent Execution Checklist

If you are an **AI agent** executing this deployment on behalf of a user:
1. **Confirm inputs**: Verify `PROJECT_ID`, `BUCKET_NAME`, and `REGION` before running any mutating command.
2. **Run pre-flight checks** (Section 2): Confirm `gcloud` auth, billing status, and `go test ./...` pass.
3. **Execute `deploy.sh`** (Option A) with non-interactive environment variables; do not print `MYNA_AUTH_SECRET` or `MYNA_UPLOAD_SECRET` to stdout.
4. **Verify**: Run `./verify_e2e.sh` and confirm all 10 checks pass.
5. **Report back**: Provide the user with the Cloud Run `Service URL`, the GCS bucket name, and instructions to mint their personal Bearer token (without exposing raw secrets in chat).

---

## 8. Troubleshooting & Teardown

### Common Issues
| Symptom | Likely Cause | Resolution |
| :--- | :--- | :--- |
| `gcloud storage buckets create` fails with `409` / already exists | GCS bucket names are globally unique across all GCP customers | Choose a more unique `BUCKET_NAME` (e.g., `<project-id>-myna-sync`). |
| Cloud Run startup fails / `MYNA_AUTH_SECRET environment variable is required` | Secret Manager binding missing or `roles/secretmanager.secretAccessor` not granted to `SA_EMAIL` | Re-run Secret Manager IAM binding (Option B, Step 4) and redeploy. |
| `403` / permission denied on GCS operations | Service account lacks `roles/storage.objectAdmin` or `roles/storage.legacyBucketReader` on `gs://${BUCKET_NAME}` | Re-apply bucket IAM bindings (Option B, Step 3). |
| `verify_e2e.sh` returns `401` on `GET /v1/me` | Token was minted with a different `MYNA_AUTH_SECRET` than the one mounted on Cloud Run | Ensure `MYNA_AUTH_SECRET` matches `gcloud secrets versions access latest --secret=myna-auth-secret` and re-mint. |

### Teardown (Remove All Provisioned Resources)
> [!WARNING]
> Deleting the GCS bucket permanently deletes all synced vault data and object versions.

```bash
gcloud run services delete "${SERVICE_NAME}" --region="${REGION}" --quiet
gcloud secrets delete myna-auth-secret --quiet
gcloud secrets delete myna-upload-secret --quiet
gcloud iam service-accounts delete "${SERVICE_ACCOUNT_NAME}@${PROJECT_ID}.iam.gserviceaccount.com" --quiet
gcloud storage rm -r "gs://${BUCKET_NAME}"
```
