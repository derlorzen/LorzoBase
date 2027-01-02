# Coolify deployment

Create an empty Compose service with [compose.yaml](compose.yaml). This is a standalone template. The default pinned image is the published 0.7.3. Set LORZ_VERSION to another released tag only after verifying it exists on GHCR.

1. In a clean checkout run `./scripts/init-env.sh`. Transfer POSTGRES_PASSWORD (hex), AUTH_SECRET, LORZ_DB_ROLE_SECRET, LORZ_MASTER_KEYS and LORZ_SETUP_TOKEN privately to the Coolify environment. Keep a second copy of the master keys outside the host. Never commit .env.
2. Set PUBLIC_URL to your HTTPS origin, set SMTP_URL and MAIL_FROM. Route the domain to app port 3000 through one trusted proxy. Do not expose the database. Keep setup private until the first administrator has enrolled MFA.
3. Deploy, check /health/ready and finish /admin/setup. Add a test row and file. Restart both services and confirm both persist. Configure off-host backups and perform a restore test before using real data.
4. Save the previous version and a verified backup before moving to a new tag. If schema changes prevent a downgrade, restore the previous backup to an isolated instance running the old tag. Validate the data before redirecting traffic. Keep the volumes intact.

Validate interpolation without printing credentials with `docker compose -f deploy/coolify/compose.yaml config --quiet` after supplying the required variables.
