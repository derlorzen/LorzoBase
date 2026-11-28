# Betrieb und Deployment

## Standard: Docker Compose

```bash
git clone https://github.com/derlorzen/LorzoBase lorzobase && cd lorzobase
./scripts/init-env.sh                 # erzeugt .env mit Zufalls-Secrets (Modus 600)
docker compose up -d
docker compose logs app | grep setupToken
# → http://localhost:3000/admin  (Setup-Token eingeben, ersten Admin anlegen)
```

Beim Start passiert automatisch und idempotent: Bootstrap der Rollen → Migrationen (Advisory-Lock, Prüfsummen, Downgrade-Schutz) → Start von API und Workern.

Für echten E-Mail-Versand setzt du in `.env` `MAIL_TRANSPORT=smtp`, `SMTP_URL=smtp://user:pass@host:587` und `AUTH_REQUIRE_EMAIL_VERIFICATION=true`.

## Hinter Reverse Proxy / HTTPS (Caddy, Traefik, Coolify)

- `PUBLIC_URL=https://app.example.com` setzen. Damit gelten: Secure-Cookies, HSTS und die Passkey-RP-ID.
- `TRUST_PROXY=1` (Anzahl der Proxy-Hops) oder eine CIDR-Liste setzen, damit IP-basierte Limits die echte Client-IP sehen. **Nicht** `true` setzen, wenn der Port auch direkt erreichbar ist.
- Health-Checks: `GET /health/live` (Prozess), `GET /health/ready` (Datenbank).

### Coolify

Ressource „Docker Compose“ mit diesem Repository anlegen (oder Image `ghcr.io/derlorzen/lorzobase:<version>`). Die Variablen aus `.env` setzt du als Secrets in Coolify. Die Domain wird auf den Service `app`, Port 3000, gelegt und `TRUST_PROXY=1` gesetzt. Coolify übernimmt TLS.

## Bestehender PostgreSQL-Server (Shared Infrastructure)

1. Datenbank anlegen: `create database myapp;`
2. Einmalig mit einem Konto mit `CREATEROLE` (idealerweise Superuser, für `BYPASSRLS` der Service-Rolle): `DATABASE_URL=postgres://admin:…@db/myapp LORZ_DB_ROLE_SECRET=… LORZ_DB_ROLE_PREFIX=myapp node cli.mjs db:bootstrap`
3. Danach läuft die App mit `LORZ_DB_AUTO_BOOTSTRAP=false` und einem `DATABASE_URL`, das Mitglied von `myapp_owner` ist (für Migrationen).
4. Jede App erhält einen eigenen Präfix. Bootstrap entzieht `PUBLIC` das `CONNECT` auf die Datenbank.

## Skalierung

| Stufe | Maßnahme                                                                                                      |
| ----- | ------------------------------------------------------------------------------------------------------------- |
| 1     | Pool-Größen anpassen (`DB_POOL_MAX`), Postgres-Ressourcen erhöhen                                             |
| 2     | Worker trennen: eine Instanz `LORZ_MODE=api` (n-fach hinter Load Balancer) + `LORZ_MODE=worker`               |
| 3     | PgBouncer (Transaction-Mode) vor PostgreSQL. Der Identitätskontext ist transaktionslokal und damit kompatibel |
| 4     | Read-Replicas / externe verwaltete Datenbank mit `DB_SSL=verify-full`                                         |

API-Instanzen sind zustandslos (Sessions, Rate-Limits von Better Auth, Jobs und Sperren liegen in PostgreSQL).

## Updates und Rollback

- Update: Image-Tag erhöhen, `docker compose up -d`. Migrationen laufen genau einmal (Advisory-Lock).
- Rollback der Anwendung: Ein älteres Image **verweigert** den Start, wenn die Datenbank neuere Migrationen enthält (Schutz vor Datenkorruption). Rollback deshalb immer zusammen mit dem Datenbank-Backup vom Update-Zeitpunkt. Vor jedem Update: `pg_dump -Fc`.
- `node cli.mjs db:status` zeigt angewandte und ausstehende Migrationen. `db:migrate --dry-run` zeigt den Plan.

## Ressourcen-Richtwerte (gemessen, siehe benchmarks/)

App-Container im Leerlauf 40 MiB (cgroup) bzw. ~105 MB RSS; unter Last mit 1.000 parallelen Verbindungen max. ~166 MB RSS. PostgreSQL mit `shared_buffers=128MB`. Damit passt die Minimalinstallation in **512 MB – 1 GB RAM**.
