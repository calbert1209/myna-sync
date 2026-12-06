# Cloud Run Deployment Guide (`s3-gateway`)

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
export S3_ACCESS_KEY_ID="your-generated-access-key"
export S3_SECRET_ACCESS_KEY="your-generated-secret-key"

chmod +x ./deploy.sh
./deploy.sh
```

## Security Model
- **Workload Identity**: Cloud Run runs under a dedicated Service Account (`s3-gateway-sa@<PROJECT_ID>.iam.gserviceaccount.com`) granted `roles/storage.objectAdmin` scoped exclusively to `gs://<BUCKET_NAME>`.
- **Secret Manager**: `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are stored in GCP Secret Manager and injected into Cloud Run at runtime.
- **Unauthenticated Cloud Run Ingress**: `--allow-unauthenticated` lets Obsidian clients reach the endpoint over HTTPS; all S3 API requests are authenticated by `s3-gateway`'s AWS SigV4 middleware (while `/_health` remains open for Cloud Run probes).

## Declarative Knative Spec
If you prefer declarative `gcloud run services replace`, fill in the placeholders in [`service.yaml`](./service.yaml) and run:
```bash
gcloud run services replace service.yaml --region="${REGION}"
```
