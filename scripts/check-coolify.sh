#!/usr/bin/env bash
# CI only. No public ports and a unique project, network and volumes per invocation.
set -euo pipefail
rand() { openssl rand -hex 32; }
project="lorzocheck$(openssl rand -hex 8)"
export POSTGRES_PASSWORD="$(rand)" AUTH_SECRET="$(rand)" LORZ_DB_ROLE_SECRET="$(rand)"
export LORZ_MASTER_KEYS="k1:$(rand)" LORZ_SETUP_TOKEN="$(rand)"
export PUBLIC_URL=https://demo.example.com SMTP_URL=smtp://localhost MAIL_FROM=test@example.com LORZ_VERSION=ci
compose() { docker compose --env-file /dev/null -p "$project" -f deploy/coolify/compose.yaml "$@"; }
trap 'compose down -v --remove-orphans' EXIT
docker tag lorzobase:ci ghcr.io/derlorzen/lorzobase:ci
docker pull postgres:17-alpine
start() { compose up -d --pull never --wait --wait-timeout 160; }
sql() { compose exec -T db psql -v ON_ERROR_STOP=1 -At -U postgres -d lorzobase -c "$1"; }
start
sql "create table public.restart_probe(id int primary key); insert into public.restart_probe values (42)"
compose exec -T app sh -c 'echo retained > /data/storage/volume-check'
compose down
start
test "$(sql 'select id from public.restart_probe')" = "42"
compose exec -T app sh -c 'test "$(cat /data/storage/volume-check)" = retained'
echo 'PostgreSQL and local storage survived re-creation.'
