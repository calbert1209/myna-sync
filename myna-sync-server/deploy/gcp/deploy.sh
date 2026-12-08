#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?Set PROJECT_ID to your GCP project ID}"
REGION="${REGION:-us-central1}"
SERVICE_NAME="${SERVICE_NAME:-myna-sync-server}"
BUCKET_NAME="${BUCKET_NAME:?Set BUCKET_NAME to your target GCS bucket name}"
SERVICE_ACCOUNT_NAME="${SERVICE_ACCOUNT_NAME:-myna-sync-server-sa}"
MYNA_AUTH_SECRET="${MYNA_AUTH_SECRET:-}"
MYNA_UPLOAD_SECRET="${MYNA_UPLOAD_SECRET:-}"

SA_EMAIL="${SERVICE_ACCOUNT_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
IMAGE_URI="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:latest"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

echo "==> Configuring GCP project: ${PROJECT_ID} (${REGION})"
gcloud config set project "${PROJECT_ID}" >/dev/null

echo "==> Enabling required GCP APIs..."
gcloud services enable \
  run.googleapis.com \
  storage.googleapis.com \
  secretmanager.googleapis.com \
  cloudbuild.googleapis.com

echo "==> Ensuring GCS bucket gs://${BUCKET_NAME} exists..."
if ! gcloud storage buckets describe "gs://${BUCKET_NAME}" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET_NAME}" \
    --location="${REGION}" \
    --uniform-bucket-level-access
fi

echo "==> Enabling Object Versioning and lifecycle policy on gs://${BUCKET_NAME}..."
gcloud storage buckets update "gs://${BUCKET_NAME}" --versioning

LIFECYCLE_FILE="${TMP_DIR}/lifecycle.json"
cat > "${LIFECYCLE_FILE}" <<'EOF'
{
  "rule": [
    {
      "action": {
        "type": "Delete"
      },
      "condition": {
        "daysSinceNoncurrentTime": 30
      }
    },
    {
      "action": {
        "type": "Delete"
      },
      "condition": {
        "age": 1,
        "matchesPrefix": [
          "_uploads/"
        ]
      }
    }
  ]
}
EOF
gcloud storage buckets update "gs://${BUCKET_NAME}" --lifecycle-file="${LIFECYCLE_FILE}"

echo "==> Ensuring Service Account ${SA_EMAIL} exists..."
if ! gcloud iam service-accounts describe "${SA_EMAIL}" >/dev/null 2>&1; then
  gcloud iam service-accounts create "${SERVICE_ACCOUNT_NAME}" \
    --display-name="Myna Sync Server Cloud Run Service Account"
fi

echo "==> Granting roles/storage.objectAdmin and roles/storage.legacyBucketReader on gs://${BUCKET_NAME} to ${SA_EMAIL}..."
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET_NAME}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.legacyBucketReader" >/dev/null

ensure_secret() {
  local secret_name="$1"
  local secret_value="$2"

  if ! gcloud secrets describe "${secret_name}" >/dev/null 2>&1; then
    gcloud secrets create "${secret_name}" --replication-policy="automatic"
  fi
  if [[ -n "${secret_value}" ]]; then
    printf "%s" "${secret_value}" | gcloud secrets versions add "${secret_name}" --data-file=-
  else
    local existing_version
    existing_version="$(gcloud secrets versions list "${secret_name}" --filter='state=ENABLED' --limit=1 --format='value(name)' 2>/dev/null || true)"
    if [[ -z "${existing_version}" ]]; then
      echo "    Generating random hex secret for ${secret_name}..."
      printf "%s" "$(openssl rand -hex 32)" | gcloud secrets versions add "${secret_name}" --data-file=-
    fi
  fi
  gcloud secrets add-iam-policy-binding "${secret_name}" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
}

echo "==> Configuring Secret Manager credentials..."
ensure_secret "myna-auth-secret" "${MYNA_AUTH_SECRET}"
ensure_secret "myna-upload-secret" "${MYNA_UPLOAD_SECRET}"

echo "==> Building container image ${IMAGE_URI} via Cloud Build..."
gcloud builds submit "${SERVER_DIR}" --tag "${IMAGE_URI}"

echo "==> Deploying ${SERVICE_NAME} to Cloud Run..."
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

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region="${REGION}" --format='value(status.url)')"
echo "==> Deployment complete!"
echo "    Service URL: ${SERVICE_URL}"
