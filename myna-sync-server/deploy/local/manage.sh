#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

ENV_FILE=".env"
ENV_EXAMPLE=".env.example"
COMPOSE_FILE="docker-compose.yml"
SERVICE_NAME="myna-sync-server"

usage() {
  cat <<'EOF'
Usage: ./manage.sh <command> [args...]

Commands:
  init                      Create .env (with random secrets & host UID/GID) and data directory
  up [compose args...]      Build and start the server in detached mode
  down [compose args...]    Stop and remove the container
  restart [compose args...] Restart the server container
  status                    Show container status
  logs [compose args...]    Follow server logs
  token <mint|revoke> ...   Mint or revoke Bearer tokens using the running container
  verify [endpoint_url]     Run the 10-step /v1 E2E smoke test (default: http://127.0.0.1:${PORT:-8080})
EOF
}

compose() {
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" "$@"
}

read_env_var() {
  local key="$1"
  local file="$2"
  local line
  line="$(grep -E "^${key}=" "${file}" | tail -n 1 || true)"
  printf '%s' "${line#*=}"
}

set_env_var() {
  local key="$1"
  local val="$2"
  local file="$3"
  local tmp
  tmp="$(mktemp "${file}.tmp.XXXXXX")"
  awk -v k="${key}" -v v="${val}" '
    BEGIN { found = 0 }
    index($0, k "=") == 1 {
      print k "=" v
      found = 1
      next
    }
    { print }
    END {
      if (!found) {
        print k "=" v
      }
    }
  ' "${file}" > "${tmp}"
  mv "${tmp}" "${file}"
}

require_env_file() {
  if [[ ! -f "${ENV_FILE}" ]]; then
    echo "Error: ${ENV_FILE} not found. Run './manage.sh init' first." >&2
    exit 1
  fi
}

cmd_init() {
  if [[ ! -f "${ENV_FILE}" ]]; then
    cp "${ENV_EXAMPLE}" "${ENV_FILE}"
    echo "==> Created ${ENV_FILE} from ${ENV_EXAMPLE}"
  else
    echo "==> ${ENV_FILE} already exists; preserving existing settings"
  fi

  local auth_secret upload_secret uid gid cur_uid cur_gid data_dir
  auth_secret="$(read_env_var "MYNA_AUTH_SECRET" "${ENV_FILE}")"
  if [[ -z "${auth_secret}" ]]; then
    auth_secret="$(openssl rand -hex 32)"
    set_env_var "MYNA_AUTH_SECRET" "${auth_secret}" "${ENV_FILE}"
    echo "==> Generated MYNA_AUTH_SECRET"
  fi

  upload_secret="$(read_env_var "MYNA_UPLOAD_SECRET" "${ENV_FILE}")"
  if [[ -z "${upload_secret}" ]]; then
    upload_secret="$(openssl rand -hex 32)"
    set_env_var "MYNA_UPLOAD_SECRET" "${upload_secret}" "${ENV_FILE}"
    echo "==> Generated MYNA_UPLOAD_SECRET"
  fi

  cur_uid="$(id -u)"
  cur_gid="$(id -g)"
  uid="$(read_env_var "MYNA_UID" "${ENV_FILE}")"
  gid="$(read_env_var "MYNA_GID" "${ENV_FILE}")"
  if [[ -z "${uid}" || "${uid}" == "1000" ]]; then
    set_env_var "MYNA_UID" "${cur_uid}" "${ENV_FILE}"
  fi
  if [[ -z "${gid}" || "${gid}" == "1000" ]]; then
    set_env_var "MYNA_GID" "${cur_gid}" "${ENV_FILE}"
  fi

  chmod 600 "${ENV_FILE}"

  data_dir="$(read_env_var "LOCAL_DATA_DIR" "${ENV_FILE}")"
  if [[ -z "${data_dir}" ]]; then
    data_dir="./data"
  fi
  mkdir -p "${data_dir}"
  echo "==> Ensured data directory exists: ${data_dir}"
  echo "==> Initialization complete. Next: ./manage.sh up"
}

cmd_verify() {
  require_env_file
  local port endpoint token
  port="$(read_env_var "PORT" "${ENV_FILE}")"
  port="${port:-8080}"
  endpoint="${1:-http://127.0.0.1:${port}}"

  token="$(compose exec -T "${SERVICE_NAME}" /app/myna-sync-server token mint --user e2e-test --ttl 5m | tr -d '\r\n')"
  if [[ -z "${token}" ]]; then
    echo "Error: failed to mint ephemeral e2e-test token via container" >&2
    exit 1
  fi

  MYNA_ENDPOINT="${endpoint}" MYNA_TOKEN="${token}" ../verify_e2e.sh
}

if [[ $# -lt 1 ]]; then
  usage
  exit 1
fi

subcmd="$1"
shift

case "${subcmd}" in
  init)
    cmd_init "$@"
    ;;
  up)
    require_env_file
    compose up -d --build "$@"
    ;;
  down)
    require_env_file
    compose down "$@"
    ;;
  restart)
    require_env_file
    compose restart "$@"
    ;;
  status)
    require_env_file
    compose ps "$@"
    ;;
  logs)
    require_env_file
    compose logs -f --tail=100 "$@"
    ;;
  token)
    require_env_file
    compose exec -T "${SERVICE_NAME}" /app/myna-sync-server token "$@"
    ;;
  verify)
    cmd_verify "$@"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "Error: unknown command '${subcmd}'" >&2
    usage >&2
    exit 1
    ;;
esac
