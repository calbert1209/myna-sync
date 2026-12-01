#!/usr/bin/env bash
set -euo pipefail

S3_ENDPOINT="${S3_ENDPOINT:?Set S3_ENDPOINT (e.g. https://s3-gateway-xxxx.a.run.app or http://localhost:8080)}"
S3_BUCKET="${S3_BUCKET:?Set S3_BUCKET to your bucket name}"
S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-${AWS_ACCESS_KEY_ID:-}}"
S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-${AWS_SECRET_ACCESS_KEY:-}}"

if [[ -z "${AWS_REGION:-}" && -z "${AWS_DEFAULT_REGION:-}" ]]; then
  if [[ -n "${REGION:-}" ]]; then
    AWS_REGION="${REGION}"
  elif [[ "${S3_ENDPOINT}" =~ \.([a-z]+-[a-z0-9]+)\.run\.app ]]; then
    AWS_REGION="${BASH_REMATCH[1]}"
  else
    AWS_REGION="us-central1"
  fi
else
  AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION}}"
fi

if [[ -z "${S3_ACCESS_KEY_ID}" || -z "${S3_SECRET_ACCESS_KEY}" ]]; then
  echo "Error: Set S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY (or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)" >&2
  exit 1
fi

export S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY AWS_REGION

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> 1. Checking /_health on ${S3_ENDPOINT}..."
curl -fsS "${S3_ENDPOINT}/_health"
echo ""

echo "==> 2. Running Go AWS SDK v2 live E2E checks against ${S3_ENDPOINT}..."
(cd "${GATEWAY_DIR}" && go test -v -count=1 ./tests -run '^TestLiveE2E$')

echo "==> E2E smoke test passed against ${S3_ENDPOINT}!"
