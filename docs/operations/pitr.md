# Point-in-Time-Recovery (PITR)

Die [Backups von LorzoBase](backups.md) sind logische Momentaufnahmen, zum Beispiel einmal pro Nacht. Wer nach einem Fehler – versehentliches `DELETE`, fehlerhafte Migration – auf **eine bestimmte Minute** zurück will, braucht zusätzlich **WAL-Archivierung**: PostgreSQL schreibt jede Änderung in das Write-Ahead-Log; archiviert man diese Dateien laufend zusammen mit regelmäßigen Basis-Backups, lässt sich jeder Zeitpunkt dazwischen wiederherstellen.

LorzoBase übernimmt das bewusst nicht selbst: Dafür gibt es ausgereifte Werkzeuge, die direkt am PostgreSQL-Server arbeiten. Empfohlen:

| Werkzeug                                | Gut für                                                     | Ablage                              |
| --------------------------------------- | ----------------------------------------------------------- | ----------------------------------- |
| [pgBackRest](https://pgbackrest.org)    | eigene Server und VPS, volle Kontrolle, Prüfung der Backups | lokal, S3, Azure, GCS, SFTP         |
| [WAL-G](https://github.com/wal-g/wal-g) | schlanke Container-Setups mit Objektspeicher                | S3 (auch R2, B2, MinIO), GCS, Azure |

Beide sind Open Source und werden seit Jahren in großem Maßstab eingesetzt.

## Was gesichert werden muss

| Teil                        | Werkzeug                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------- |
| Datenbank bis zur Minute    | pgBackRest oder WAL-G (diese Anleitung)                                                            |
| Storage-Dateien             | Dateisicherung von LorzoBase (`BACKUP_FILES`) oder Versionierung des S3-Anbieters                  |
| Konfiguration und Schlüssel | `.env` bzw. Umgebungsvariablen, **vor allem `LORZ_MASTER_KEYS`** – getrennt und sicher aufbewahren |

Ohne `LORZ_MASTER_KEYS` sind verschlüsselte Secrets, Dateien und Backups nach einer Wiederherstellung nicht lesbar.

## Variante A: pgBackRest (Docker Compose)

Das offizielle `postgres`-Image enthält pgBackRest nicht. Ein kleines eigenes Image:

```dockerfile
# postgres-pitr/Dockerfile
FROM postgres:17
RUN apt-get update && apt-get install -y --no-install-recommends pgbackrest \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/lib/pgbackrest /var/log/pgbackrest /etc/pgbackrest \
 && chown -R postgres:postgres /var/lib/pgbackrest /var/log/pgbackrest /etc/pgbackrest
```

```ini
# postgres-pitr/pgbackrest.conf  →  /etc/pgbackrest/pgbackrest.conf
[global]
repo1-type=s3
repo1-path=/lorzobase
repo1-s3-bucket=meine-backups
repo1-s3-endpoint=s3.eu-central-1.amazonaws.com
repo1-s3-region=eu-central-1
repo1-retention-full=2
repo1-cipher-type=aes-256-cbc
start-fast=y
compress-type=zst
# Schlüssel über Umgebungsvariablen: PGBACKREST_REPO1_S3_KEY, PGBACKREST_REPO1_S3_KEY_SECRET,
# PGBACKREST_REPO1_CIPHER_PASS – nie in diese Datei schreiben.

[lorzobase]
pg1-path=/var/lib/postgresql/data
```

```yaml
# docker-compose.override.yml
services:
  db:
    build: ./postgres-pitr
    command:
      - postgres
      - -c
      - wal_level=replica
      - -c
      - archive_mode=on
      - -c
      - archive_command=pgbackrest --stanza=lorzobase archive-push %p
      - -c
      - archive_timeout=60 # spätestens jede Minute ein WAL-Segment archivieren
      - -c
      - max_wal_senders=3
    volumes:
      - ./postgres-pitr/pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro
    environment:
      PGBACKREST_REPO1_S3_KEY: ${PGBACKREST_S3_KEY}
      PGBACKREST_REPO1_S3_KEY_SECRET: ${PGBACKREST_S3_SECRET}
      PGBACKREST_REPO1_CIPHER_PASS: ${PGBACKREST_CIPHER_PASS}
```

Einmalig einrichten und prüfen:

```bash
docker compose exec -u postgres db pgbackrest --stanza=lorzobase stanza-create
docker compose exec -u postgres db pgbackrest --stanza=lorzobase check     # archiviert ein WAL-Segment testweise
docker compose exec -u postgres db pgbackrest --stanza=lorzobase --type=full backup
```

Regelmäßig (Cron auf dem Host): wöchentlich `--type=full`, täglich `--type=diff`. Übersicht: `pgbackrest info`.

### Wiederherstellen auf einen Zeitpunkt

```bash
docker compose stop app db
# Vorher eine Kopie des Datenvolumes anlegen (z. B. Snapshot beim Hoster oder `docker run --rm -v <volume>:/v alpine tar …`),
# falls der Restore nicht den gewünschten Stand ergibt.
docker compose run --rm -u postgres --entrypoint pgbackrest db \
  --stanza=lorzobase --delta --type=time "--target=2026-11-29 14:05:00+01" --target-action=promote restore
docker compose start db       # spielt WAL bis zum Zeitpunkt ein und wird dann normal beschreibbar
docker compose start app
```

Danach im Admin prüfen (Übersicht, Datenbank-Ansicht) und – falls Dateien gelöscht wurden – `lorz backup:restore-files <id>` mit dem passenden LorzoBase-Backup ausführen.

## Variante B: WAL-G (S3)

```dockerfile
# postgres-walg/Dockerfile
FROM postgres:17
# Version und Dateinamen von https://github.com/wal-g/wal-g/releases übernehmen
# (Build „pg“ für die passende Architektur: amd64 oder aarch64/arm64).
ARG WALG_URL
ADD ${WALG_URL} /tmp/walg.tgz
RUN mkdir /tmp/walg && tar -xzf /tmp/walg.tgz -C /tmp/walg \
 && install -m 0755 "$(find /tmp/walg -type f -name 'wal-g*' | head -n1)" /usr/local/bin/wal-g \
 && rm -rf /tmp/walg /tmp/walg.tgz
```

Bauen mit `docker compose build --build-arg WALG_URL=<Link zur Release-Datei> db`.

```yaml
services:
  db:
    build: ./postgres-walg
    command:
      [
        "postgres",
        "-c",
        "wal_level=replica",
        "-c",
        "archive_mode=on",
        "-c",
        "archive_command=wal-g wal-push %p",
        "-c",
        "archive_timeout=60",
      ]
    environment:
      WALG_S3_PREFIX: s3://meine-backups/lorzobase
      AWS_REGION: eu-central-1
      AWS_ACCESS_KEY_ID: ${WALG_KEY}
      AWS_SECRET_ACCESS_KEY: ${WALG_SECRET}
      WALG_LIBSODIUM_KEY: ${WALG_ENCRYPTION_KEY} # 32 Byte, Verschlüsselung der Backups
      PGDATA: /var/lib/postgresql/data
```

```bash
docker compose exec -u postgres db wal-g backup-push /var/lib/postgresql/data   # Basis-Backup (täglich per Cron)
docker compose exec -u postgres db wal-g backup-list
docker compose exec -u postgres db wal-g delete retain FULL 7 --confirm           # Aufbewahrung
```

Wiederherstellen auf einen Zeitpunkt: Dienste stoppen, leeres Datenverzeichnis, `wal-g backup-fetch /var/lib/postgresql/data LATEST`, dann in `postgresql.auto.conf`:

```ini
restore_command = 'wal-g wal-fetch %f %p'
recovery_target_time = '2026-11-29 14:05:00+01'
recovery_target_action = 'promote'
```

und eine leere Datei `recovery.signal` im Datenverzeichnis anlegen; danach `db` und `app` starten.

## Empfehlungen

- **Üben**: Einmal im Quartal auf einen Testserver wiederherstellen. Ein nie eingespieltes Backup ist keine Sicherung. Die logischen Backups prüft LorzoBase mit dem [Restore-Test](backups.md#restore-test) automatisch; für PITR übernimmt das `pgbackrest verify` bzw. ein Test-Restore.
- **Überwachen**: `pg_stat_archiver` (`failed_count`, `last_archived_time`) – fällt die Archivierung aus, wächst `pg_wal` bis die Platte voll ist. Mit [`/metrics`](monitoring.md) und `postgres_exporter` lässt sich das alarmieren.
- **Getrennt lagern**: Archiv in einem anderen Rechenzentrum oder bei einem anderen Anbieter als der Server.
- **Verschlüsseln**: `repo1-cipher-type` (pgBackRest) bzw. `WALG_LIBSODIUM_KEY` (WAL-G); die Schlüssel wie `LORZ_MASTER_KEYS` sicher und getrennt aufbewahren.
- **Verwaltete Datenbanken** (z. B. bei Hostern mit „Managed PostgreSQL“) bringen PITR meist schon mit – dann reicht deren Einstellung, und LorzoBase sichert zusätzlich die Dateien.
