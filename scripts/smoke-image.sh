#!/usr/bin/env bash
# Starts a built image like docker-compose.yml does (read-only, no capabilities, 384 MB) next to
# PostgreSQL and checks everything that depends on the base image: start, image transformations,
# Edge Functions (Deno), backup and restore (pg_dump/pg_restore).
# Usage: scripts/smoke-image.sh <image>
set -euo pipefail
image=${1:?usage: smoke-image.sh <image>}
root=$(cd "$(dirname "$0")/.." && pwd)
id=lorz-smoke-$$
rand() { od -An -N32 -tx1 /dev/urandom | tr -dc '0-9a-f'; }
cleanup() {
  code=$?
  if [ "$code" != 0 ]; then docker logs --tail 40 "$id-app" 2>&1 || true; fi
  docker rm -f "$id-app" "$id-db" >/dev/null 2>&1 || true
  docker volume rm "$id-data" >/dev/null 2>&1 || true
  docker network rm "$id" >/dev/null 2>&1 || true
  exit "$code"
}
trap cleanup EXIT

pw=$(rand)
docker network create "$id" >/dev/null
docker run -d --name "$id-db" --network "$id" -e POSTGRES_PASSWORD="$pw" postgres:17-alpine >/dev/null
docker run -d --name "$id-app" --network "$id" --memory 384m --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges:true -p 127.0.0.1::3000 -v "$id-data:/data" \
  -v "$root/tests/fixtures/edge:/edge:ro" \
  -e DATABASE_URL="postgres://postgres:$pw@$id-db:5432/postgres" \
  -e LORZ_DB_ROLE_SECRET="$(rand)" -e AUTH_SECRET="$(rand)" -e LORZ_MASTER_KEYS="k1:$(rand)" \
  -e LORZ_DB_AUTO_BOOTSTRAP=true -e LORZ_DB_AUTO_MIGRATE=true -e PUBLIC_URL=http://localhost:3000 \
  -e MAIL_TRANSPORT=log -e AUTH_REQUIRE_EMAIL_VERIFICATION=false \
  -e STORAGE_LOCAL_ROOT=/data/storage -e STORAGE_TMP_DIR=/data/tmp \
  -e LORZ_MODULES=auth,tenants,data-api,mail,supabase-compat,secrets,storage,functions,realtime,supabase-db \
  -e LORZ_EDGE_FUNCTIONS_DIR=/edge/functions \
  "$image" >/dev/null
url=http://$(docker port "$id-app" 3000/tcp | head -1)

for _ in $(seq 1 90); do
  curl -sf "$url/health/ready" >/dev/null && break
  # The first start may lose the race against PostgreSQL's own initialisation.
  [ "$(docker inspect -f '{{.State.Running}}' "$id-app")" = true ] || docker start "$id-app" >/dev/null
  sleep 1
done
echo "ready:   $(curl -sf "$url/health/ready")"

docker exec "$id-app" node -e '
  require("sharp")({ create: { width: 64, height: 64, channels: 3, background: "red" } })
    .resize(16).webp().toBuffer({ resolveWithObject: true })
    .then(({ info }) => { if (info.width !== 16 || info.format !== "webp") throw new Error("wrong result"); })
    .then(() => console.log("sharp:   ok"), (e) => { console.error(e); process.exit(1); })'

edge=$(curl -sf -H 'authorization: smoke' "$url/functions/v1/webhook")
[ "$edge" = '{"authorization":"smoke"}' ] || { echo "unexpected Edge Function answer: $edge"; exit 1; }
echo "deno:    ok"

docker exec "$id-app" node cli.mjs backup:create
docker exec "$id-app" node cli.mjs backup:test-restore latest
echo "backup:  ok"
echo "$(docker exec "$id-app" uname -m): $image passed"
