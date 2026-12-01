#!/usr/bin/env bash
# The real image: build it, then check that it refuses to start without configuration, holds only
# what it needs, declares its volume and health check, and runs a pass that fails cleanly when
# Dokploy can't be reached. Needs Docker.
set -euo pipefail
cd "$(dirname "$0")/.."

name="dokploy-bridge-test-$$"
docker build -q -t "$name" . >/dev/null
trap 'docker rmi -f "$name" >/dev/null 2>&1 || true' EXIT

fail=0
check() { # description, expected, actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected '$2', got '$3'"; fail=1; fi
}
contains() { # description, needle, haystack
  if grep -qF -- "$2" <<<"$3"; then echo "ok   $1"; else echo "FAIL $1: no '$2' in:"; echo "$3" | sed 's/^/     /'; fail=1; fi
}
run() { docker run --rm "$@" "$name" 2>&1; }

out=$(run || true)
contains "refuses to start without an API key" "DOKPLOY_API_KEY is required" "$out"
code=$(docker run --rm "$name" >/dev/null 2>&1; echo $?)
check "and exits with an error" "1" "$code"

out=$(run -e DOKPLOY_API_KEY=k -e KUMA_URL=ftp://x || true)
contains "reports a bad setting" "KUMA_URL must be an http(s) URL" "$out"

# One pass against a port nothing listens on: the pass fails, is logged, and the process ends.
out=$(run -e DOKPLOY_API_KEY=k -e DOKPLOY_URL=http://127.0.0.1:9 -e ONCE=true)
contains "starts and names its version" "dokploy-bridge $(sed -n 's/^ *"version": *"\(.*\)",*$/\1/p' package.json) starting" "$out"
contains "an unreachable Dokploy is explained" "same Docker network as Dokploy" "$out"

files=$(docker run --rm --entrypoint sh "$name" -c 'cd /app && find . -type f | sort | tr "\n" " "')
check "the image holds package.json and src/ only" \
  "$({ echo ./package.json; find ./src -type f; } | sort | tr '\n' ' ')" "$files"
check "it has no runtime dependencies to install" "no" \
  "$(docker run --rm --entrypoint sh "$name" -c '[ -d /app/node_modules ] && echo yes || echo no')"

check "state lives in the /data volume" "map[/data:{}]" "$(docker inspect --format '{{.Config.Volumes}}' "$name")"
contains "the image has a HEALTHCHECK" "src/healthcheck.mjs" "$(docker inspect --format '{{.Config.Healthcheck.Test}}' "$name")"
out=$(docker run --rm --entrypoint node "$name" src/healthcheck.mjs 2>&1 || true)
contains "unhealthy before the first pass" "no heartbeat yet" "$out"
exit $fail
