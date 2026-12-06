#!/usr/bin/env bash
set -euo pipefail

MYNA_ENDPOINT="${MYNA_ENDPOINT:?Set MYNA_ENDPOINT (e.g. https://myna-sync-server-xxxx.a.run.app or http://localhost:8080)}"
MYNA_ENDPOINT="${MYNA_ENDPOINT%/}"
MYNA_TOKEN="${MYNA_TOKEN:-}"
MYNA_AUTH_SECRET="${MYNA_AUTH_SECRET:-}"
VAULT_ID="${MYNA_E2E_VAULT:-e2e-smoke}"
PART_BYTES="${MYNA_E2E_PART_BYTES:-4096}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -z "${MYNA_TOKEN}" ]]; then
  if [[ -n "${MYNA_AUTH_SECRET}" ]]; then
    export MYNA_AUTH_SECRET
    if [[ -x "${SERVER_DIR}/myna-sync-server" ]]; then
      MYNA_TOKEN="$("${SERVER_DIR}/myna-sync-server" token mint --user e2e-test)"
    elif command -v go >/dev/null 2>&1 && [[ -f "${SERVER_DIR}/main.go" ]]; then
      MYNA_TOKEN="$(cd "${SERVER_DIR}" && go run . token mint --user e2e-test)"
    else
      echo "Error: MYNA_TOKEN is unset and neither myna-sync-server binary nor Go toolchain is available to mint one." >&2
      exit 1
    fi
  else
    echo "Error: Set MYNA_TOKEN (or set MYNA_AUTH_SECRET to mint an e2e-test token automatically)." >&2
    exit 1
  fi
fi

if [[ -z "${MYNA_TOKEN}" ]]; then
  echo "Error: Failed to obtain MYNA_TOKEN." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

urlencode() {
  local LC_ALL=C
  local s="$1"
  local i ch
  for ((i = 0; i < ${#s}; i++)); do
    ch="${s:i:1}"
    case "${ch}" in
      [a-zA-Z0-9.~_-]) printf '%s' "${ch}" ;;
      *) printf '%%%02X' "'${ch}" ;;
    esac
  done
}

json_get_string() {
  local file="$1"
  local field="$2"
  if command -v jq >/dev/null 2>&1; then
    jq -er --arg f "${field}" '.[$f] // empty' "${file}"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
val = data.get(sys.argv[2], "")
if not isinstance(val, str) or not val:
    sys.exit(1)
print(val)
' "${file}" "${field}"
  else
    sed -nE "s/.*\"${field}\"[[:space:]]*:[[:space:]]*\"(([^\"\\\\]|\\\\.)*)\".*/\1/p" "${file}" | head -n 1 | sed 's/\\"/"/g; s/\\\\/\\/g'
  fi
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "${s}"
}

assert_status() {
  local actual="$1"
  local expected="$2"
  local step="$3"
  local body_file="${4:-}"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "FAIL [${step}]: expected HTTP ${expected}, got ${actual}" >&2
    if [[ -n "${body_file}" && -s "${body_file}" ]]; then
      echo "Response body:" >&2
      cat "${body_file}" >&2
      echo "" >&2
    fi
    exit 1
  fi
}

RUN_ID="$(date +%s)-$$"
PREFIX="e2e/${RUN_ID}/"
PREFIX_ENC="$(urlencode "${PREFIX}")"
KEY_SMALL="e2e/${RUN_ID}/small.txt"
KEY_SMALL_ENC="$(urlencode "${KEY_SMALL}")"
KEY_CHUNKED="e2e/${RUN_ID}/chunked.bin"
KEY_CHUNKED_ENC="$(urlencode "${KEY_CHUNKED}")"

MTIME_SMALL="1733450000123"
CTIME_SMALL="1733400000456"

echo "==> 1. Checking GET /_health on ${MYNA_ENDPOINT}..."
status="$(curl -sS -o "${TMP_DIR}/health.json" -w "%{http_code}" "${MYNA_ENDPOINT}/_health")"
assert_status "${status}" "200" "GET /_health" "${TMP_DIR}/health.json"
grep -q '"ok"' "${TMP_DIR}/health.json" || { echo "FAIL [GET /_health]: unexpected body" >&2; cat "${TMP_DIR}/health.json" >&2; exit 1; }

echo "==> 2. Verifying unauthenticated GET /v1/me returns 401..."
status="$(curl -sS -o "${TMP_DIR}/me_unauth.json" -w "%{http_code}" "${MYNA_ENDPOINT}/v1/me")"
assert_status "${status}" "401" "unauthenticated GET /v1/me" "${TMP_DIR}/me_unauth.json"

echo "==> 3. Verifying authenticated GET /v1/me returns 200..."
status="$(curl -sS -o "${TMP_DIR}/me.json" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/me")"
assert_status "${status}" "200" "GET /v1/me" "${TMP_DIR}/me.json"
USER_ID="$(json_get_string "${TMP_DIR}/me.json" "userId")"
if [[ -z "${USER_ID}" ]]; then
  echo "FAIL [GET /v1/me]: missing userId in response" >&2
  cat "${TMP_DIR}/me.json" >&2
  exit 1
fi
echo "    Authenticated as userId=${USER_ID}"

echo "==> 4. Creating and listing vault '${VAULT_ID}' (POST /v1/vaults + GET /v1/vaults)..."
status="$(curl -sS -o "${TMP_DIR}/vault_create.json" -w "%{http_code}" \
  -X POST \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"id\":\"${VAULT_ID}\"}" \
  "${MYNA_ENDPOINT}/v1/vaults")"
if [[ "${status}" != "201" && "${status}" != "200" ]]; then
  assert_status "${status}" "201" "POST /v1/vaults" "${TMP_DIR}/vault_create.json"
fi

status="$(curl -sS -o "${TMP_DIR}/vaults.json" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults")"
assert_status "${status}" "200" "GET /v1/vaults" "${TMP_DIR}/vaults.json"
grep -q "\"${VAULT_ID}\"" "${TMP_DIR}/vaults.json" || {
  echo "FAIL [GET /v1/vaults]: vault '${VAULT_ID}' not found in listing" >&2
  cat "${TMP_DIR}/vaults.json" >&2
  exit 1
}

echo "==> 5. Uploading small object via PUT /v1/vaults/${VAULT_ID}/objects/content..."
printf 'hello myna sync e2e %s\n' "${RUN_ID}" > "${TMP_DIR}/small.txt"
printf 'hello' > "${TMP_DIR}/small_range.expected"

status="$(curl -sS -o "${TMP_DIR}/put_small.json" -w "%{http_code}" \
  -X PUT \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: text/plain" \
  -H "X-Myna-Mtime-Cli: ${MTIME_SMALL}" \
  -H "X-Myna-Ctime-Cli: ${CTIME_SMALL}" \
  --data-binary "@${TMP_DIR}/small.txt" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects/content?key=${KEY_SMALL_ENC}")"
assert_status "${status}" "200" "PUT small object" "${TMP_DIR}/put_small.json"

echo "==> 6. Checking HEAD /v1/vaults/${VAULT_ID}/objects metadata headers..."
status="$(curl -sS -I -o /dev/null -D "${TMP_DIR}/head.headers" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects?key=${KEY_SMALL_ENC}")"
assert_status "${status}" "200" "HEAD object"
tr -d '\r' < "${TMP_DIR}/head.headers" > "${TMP_DIR}/head.headers.clean"
for pattern in \
  "^content-length:" \
  "^etag:" \
  "^last-modified:" \
  "^x-myna-mtime-cli:[[:space:]]*${MTIME_SMALL}$" \
  "^x-myna-ctime-cli:[[:space:]]*${CTIME_SMALL}$"; do
  if ! grep -qiE "${pattern}" "${TMP_DIR}/head.headers.clean"; then
    echo "FAIL [HEAD object]: missing or mismatched header matching '${pattern}'" >&2
    cat "${TMP_DIR}/head.headers.clean" >&2
    exit 1
  fi
done

echo "==> 7. Listing objects via GET /v1/vaults/${VAULT_ID}/objects..."
status="$(curl -sS -o "${TMP_DIR}/list.json" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects?prefix=${PREFIX_ENC}")"
assert_status "${status}" "200" "GET /objects" "${TMP_DIR}/list.json"
for expected_substr in "\"${KEY_SMALL}\"" "${MTIME_SMALL}" "${CTIME_SMALL}" "\"mtimeSvr\""; do
  if ! grep -q "${expected_substr}" "${TMP_DIR}/list.json"; then
    echo "FAIL [GET /objects]: listing missing ${expected_substr}" >&2
    cat "${TMP_DIR}/list.json" >&2
    exit 1
  fi
done

echo "==> 8. Verifying full GET and Range: bytes=0-4 (206) downloads..."
status="$(curl -sS -o "${TMP_DIR}/small.got" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects/content?key=${KEY_SMALL_ENC}")"
assert_status "${status}" "200" "GET full object" "${TMP_DIR}/small.got"
cmp -s "${TMP_DIR}/small.txt" "${TMP_DIR}/small.got" || {
  echo "FAIL [GET full object]: downloaded content mismatch" >&2
  exit 1
}

status="$(curl -sS -o "${TMP_DIR}/small.range" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Range: bytes=0-4" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects/content?key=${KEY_SMALL_ENC}")"
assert_status "${status}" "206" "GET Range bytes=0-4" "${TMP_DIR}/small.range"
cmp -s "${TMP_DIR}/small_range.expected" "${TMP_DIR}/small.range" || {
  echo "FAIL [GET Range bytes=0-4]: expected 'hello', got '$(cat "${TMP_DIR}/small.range")'" >&2
  exit 1
}

echo "==> 9. Verifying chunked upload (create -> 2x parts -> complete -> GET verify)..."
head -c "${PART_BYTES}" /dev/urandom > "${TMP_DIR}/part1.bin"
head -c "${PART_BYTES}" /dev/urandom > "${TMP_DIR}/part2.bin"
cat "${TMP_DIR}/part1.bin" "${TMP_DIR}/part2.bin" > "${TMP_DIR}/chunked.expected"

status="$(curl -sS -o "${TMP_DIR}/upload_init.json" -w "%{http_code}" \
  -X POST \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"key\":\"${KEY_CHUNKED}\",\"contentType\":\"application/octet-stream\",\"mtimeCli\":1733450001000,\"ctimeCli\":1733400001000}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/uploads")"
if [[ "${status}" != "201" && "${status}" != "200" ]]; then
  assert_status "${status}" "201" "POST /uploads" "${TMP_DIR}/upload_init.json"
fi
UPLOAD_ID="$(json_get_string "${TMP_DIR}/upload_init.json" "uploadId")"
if [[ -z "${UPLOAD_ID}" ]]; then
  echo "FAIL [POST /uploads]: missing uploadId" >&2
  cat "${TMP_DIR}/upload_init.json" >&2
  exit 1
fi
UPLOAD_ID_ENC="$(urlencode "${UPLOAD_ID}")"

status="$(curl -sS -o "${TMP_DIR}/part1.json" -w "%{http_code}" \
  -X PUT \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: application/octet-stream" \
  --data-binary "@${TMP_DIR}/part1.bin" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/uploads/${UPLOAD_ID_ENC}/parts/1")"
assert_status "${status}" "200" "PUT /parts/1" "${TMP_DIR}/part1.json"
ETAG_1="$(json_get_string "${TMP_DIR}/part1.json" "etag")"

status="$(curl -sS -o "${TMP_DIR}/part2.json" -w "%{http_code}" \
  -X PUT \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: application/octet-stream" \
  --data-binary "@${TMP_DIR}/part2.bin" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/uploads/${UPLOAD_ID_ENC}/parts/2")"
assert_status "${status}" "200" "PUT /parts/2" "${TMP_DIR}/part2.json"
ETAG_2="$(json_get_string "${TMP_DIR}/part2.json" "etag")"

if [[ -z "${ETAG_1}" || -z "${ETAG_2}" ]]; then
  echo "FAIL [PUT /parts]: missing part ETag(s)" >&2
  exit 1
fi

COMPLETE_BODY="{\"parts\":[{\"partNumber\":1,\"etag\":$(json_escape "${ETAG_1}")},{\"partNumber\":2,\"etag\":$(json_escape "${ETAG_2}")}]}"
status="$(curl -sS -o "${TMP_DIR}/upload_complete.json" -w "%{http_code}" \
  -X POST \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "${COMPLETE_BODY}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/uploads/${UPLOAD_ID_ENC}/complete")"
assert_status "${status}" "200" "POST /complete" "${TMP_DIR}/upload_complete.json"

status="$(curl -sS -o "${TMP_DIR}/chunked.got" -w "%{http_code}" \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects/content?key=${KEY_CHUNKED_ENC}")"
assert_status "${status}" "200" "GET chunked object" "${TMP_DIR}/chunked.got"
cmp -s "${TMP_DIR}/chunked.expected" "${TMP_DIR}/chunked.got" || {
  echo "FAIL [GET chunked object]: assembled content mismatch" >&2
  exit 1
}

echo "==> 10. Deleting both test objects (DELETE /v1/vaults/${VAULT_ID}/objects)..."
status="$(curl -sS -o "${TMP_DIR}/del_small.out" -w "%{http_code}" \
  -X DELETE \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects?key=${KEY_SMALL_ENC}")"
assert_status "${status}" "204" "DELETE small object" "${TMP_DIR}/del_small.out"

status="$(curl -sS -o "${TMP_DIR}/del_chunked.out" -w "%{http_code}" \
  -X DELETE \
  -H "Authorization: Bearer ${MYNA_TOKEN}" \
  "${MYNA_ENDPOINT}/v1/vaults/${VAULT_ID}/objects?key=${KEY_CHUNKED_ENC}")"
assert_status "${status}" "204" "DELETE chunked object" "${TMP_DIR}/del_chunked.out"

echo "==> All 10 /v1 E2E checks passed against ${MYNA_ENDPOINT}!"
