#!/usr/bin/env sh
# Creates a .env file with strong random secrets for docker compose.
# Never overwrites an existing file.
set -eu
if [ -f .env ]; then
  echo ".env already exists - leaving it untouched." >&2
  exit 0
fi
rand() { od -An -N36 -tx1 /dev/urandom | tr -dc '0-9a-f'; }
umask 077
{
  echo "POSTGRES_PASSWORD=$(rand)"
  echo "LORZ_DB_ROLE_SECRET=$(rand)"
  echo "AUTH_SECRET=$(rand)"
  echo "# Master key for secrets and encrypted storage. Keep a backup OUTSIDE the database backup!"
  echo "LORZ_MASTER_KEYS=k1:$(od -An -N32 -tx1 /dev/urandom | tr -dc '0-9a-f')"
  echo "# One-time token for the first admin account (setup assistant at /admin/setup)."
  echo "LORZ_SETUP_TOKEN=$(rand)"
  echo "PUBLIC_URL=http://localhost:3000"
  echo "# For real e-mail delivery: MAIL_TRANSPORT=smtp, SMTP_URL=smtp://user:pass@host:587,"
  echo "# then AUTH_REQUIRE_EMAIL_VERIFICATION=true."
  echo "MAIL_TRANSPORT=log"
  echo "AUTH_REQUIRE_EMAIL_VERIFICATION=false"
} > .env
echo "wrote .env (mode 600)"
