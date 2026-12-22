#!/bin/sh
# Starts the image as compose.yaml does, uses it, and checks what a break-in would find.
set -eu
image=${1:-planar-relay:test}
name=relay-test-$$
port=${PORT:-18080}
trap 'docker rm -f "$name" >/dev/null 2>&1; docker volume rm "$name" >/dev/null 2>&1' EXIT
run() {
  docker run -d --name "$name" --user 65532:65532 --read-only --cap-drop ALL --security-opt no-new-privileges \
    --pids-limit 64 --memory 256m --memory-swap 256m --cpus 1 -v "$name:/data" -p "127.0.0.1:$port:8080" "$image" >/dev/null
  i=0
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ]; do
    i=$((i + 1))
    [ "$i" -lt 60 ] && [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || { docker logs "$name"; exit 1; }
    sleep 1
  done
}
run
RELAY=http://127.0.0.1:$port node "$(dirname "$0")/live.ts" write > "${TMPDIR:-/tmp}/$name.json"
if docker exec "$name" /bin/sh -c true 2>/dev/null; then echo "there is a shell in the image"; exit 1; fi
docker exec "$name" /nodejs/bin/node --permission --allow-fs-read=/app -e '
  const tries = { files: () => require("fs").readdirSync("/etc"), data: () => require("fs").readdirSync("/data"), programs: () => require("child_process").spawnSync("/nodejs/bin/node") };
  for (const [name, attempt] of Object.entries(tries)) { let open = true; try { attempt(); } catch (e) { open = e.code !== "ERR_ACCESS_DENIED"; } if (open) { console.error("not blocked: " + name); process.exit(1); } }'
echo "memory: $(docker stats --no-stream --format '{{.MemUsage}}' "$name")"
docker stop "$name" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || { echo "did not stop cleanly"; docker logs "$name"; exit 1; }
if docker logs "$name" 2>&1 | grep -iE 'warning|error|172\.|127\.'; then echo "unexpected log"; exit 1; fi
docker rm "$name" >/dev/null
run
RELAY=http://127.0.0.1:$port node "$(dirname "$0")/live.ts" read < "${TMPDIR:-/tmp}/$name.json"
rm -f "${TMPDIR:-/tmp}/$name.json"
echo "container: ok"
