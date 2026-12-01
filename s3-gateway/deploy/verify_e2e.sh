#!/usr/bin/env bash
set -euo pipefail

S3_ENDPOINT="${S3_ENDPOINT:?Set S3_ENDPOINT (e.g. https://s3-gateway-xxxx.a.run.app or http://localhost:8080)}"
S3_BUCKET="${S3_BUCKET:?Set S3_BUCKET to your bucket name}"
AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-${S3_ACCESS_KEY_ID:-}}"
AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-${S3_SECRET_ACCESS_KEY:-}}"
AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-central1}"

export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION

if [[ -z "${AWS_ACCESS_KEY_ID}" || -z "${AWS_SECRET_ACCESS_KEY}" ]]; then
  echo "Error: Set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY (or S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY)" >&2
  exit 1
fi

echo "==> 1. Checking /healthz on ${S3_ENDPOINT}..."
curl -fsS "${S3_ENDPOINT}/healthz"
echo ""

TMP_FILE="$(mktemp)"
DOWN_FILE="$(mktemp)"
trap 'rm -f "${TMP_FILE}" "${DOWN_FILE}"' EXIT
printf "obsidian-e2e-payload-%s\n" "$(date +%s)" > "${TMP_FILE}"
TEST_KEY="rs-e2e-check-$(date +%s).txt"

echo "==> 2. Testing HeadBucket & ListObjectsV2..."
aws --endpoint-url "${S3_ENDPOINT}" s3api head-bucket --bucket "${S3_BUCKET}"
aws --endpoint-url "${S3_ENDPOINT}" s3api list-objects-v2 --bucket "${S3_BUCKET}" --max-keys 10 >/dev/null

echo "==> 3. Testing PutObject with x-amz-meta-mtime..."
aws --endpoint-url "${S3_ENDPOINT}" s3api put-object \
  --bucket "${S3_BUCKET}" \
  --key "${TEST_KEY}" \
  --body "${TMP_FILE}" \
  --metadata "mtime=1700000000.123,ctime=1699999000.456,modification_time=1700000000123" >/dev/null

echo "==> 4. Testing HeadObject metadata..."
aws --endpoint-url "${S3_ENDPOINT}" s3api head-object \
  --bucket "${S3_BUCKET}" \
  --key "${TEST_KEY}" | grep -q "1700000000.123"

echo "==> 5. Testing GetObject & payload equality..."
aws --endpoint-url "${S3_ENDPOINT}" s3api get-object \
  --bucket "${S3_BUCKET}" \
  --key "${TEST_KEY}" \
  "${DOWN_FILE}" >/dev/null
cmp -s "${TMP_FILE}" "${DOWN_FILE}"

echo "==> 6. Testing DeleteObject..."
aws --endpoint-url "${S3_ENDPOINT}" s3api delete-object \
  --bucket "${S3_BUCKET}" \
  --key "${TEST_KEY}" >/dev/null

echo "==> E2E smoke test passed against ${S3_ENDPOINT}!"
