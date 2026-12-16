#!/usr/bin/env bash
# Usage: infra/scripts/smoke.sh https://staging.example.com
# Override HEALTH_PATH / READY_PATH to match the API.
set -euo pipefail
url=${1:?staging URL required}
[[ $url == https://* ]] || { echo "FAIL: URL must be https" >&2; exit 1; }
for path in "${HEALTH_PATH:-/health/live}" "${READY_PATH:-/health/ready}"; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "$url$path")
  echo "$path -> $code"
  [ "$code" = 200 ] || { echo "FAIL" >&2; exit 1; }
done
echo "PASS (microphone must still be checked by hand)"
