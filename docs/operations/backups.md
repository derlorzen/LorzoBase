# Backups und Restore

LorzoBase sichert die Datenbank logisch mit `pg_dump` (Custom-Format, komprimiert) und legt die Datei über einen Storage-Treiber ab: lokal, S3-kompatibel, FTP/FTPS oder SFTP. Das Docker-Image enthält `pg_dump`/`pg_restore` (PostgreSQL 17, kompatibel mit Servern bis Version 17).

## Ablauf eines Backups

1. `pg_dump` mit der Owner-Verbindung (`DATABASE_URL`). Das Passwort wird über `PGPASSWORD` übergeben, nie auf der Kommandozeile (nicht in `ps` sichtbar) und nie geloggt.
2. **Prüfung**: `pg_restore --list` muss das Archiv lesen können; Anzahl der Einträge und PostgreSQL-Version werden gespeichert.
3. **Verschlüsselung** (Standard, sobald `LORZ_MASTER_KEYS` gesetzt ist): AES-256-GCM mit eigenem Datenschlüssel, der mit dem Master-Key verpackt wird – wie bei Storage und Secrets.
4. SHA-256 und Größe werden in `lorz.backups` vermerkt, dann wird die Datei abgelegt (Schlüssel `_backups/db/<uuid>`).
5. **Aufbewahrung**: nur die neuesten `BACKUP_KEEP` erfolgreichen Backups bleiben erhalten, ältere werden gelöscht.

Jeder Lauf erscheint im Audit-Log (`backup.created` / `backup.failed`).

## Konfiguration

| Variable                          | Standard                      | Bedeutung                                                   |
| --------------------------------- | ----------------------------- | ----------------------------------------------------------- |
| `BACKUP_DRIVER`                   | `local`                       | `local`, `s3`, `ftp`, `sftp` (Treiber wie bei Storage)      |
| `BACKUP_CRON`                     | –                             | UTC-Zeitplan, z. B. `15 3 * * *`; benötigt das Modul `jobs` |
| `BACKUP_KEEP`                     | `7`                           | Anzahl aufbewahrter Backups                                 |
| `BACKUP_ENCRYPT`                  | an, wenn Master-Key vorhanden | Verschlüsselung                                             |
| `BACKUP_TIMEOUT_SECONDS`          | `3600`                        | Abbruch langer Läufe                                        |
| `PG_DUMP_PATH`, `PG_RESTORE_PATH` | `pg_dump`, `pg_restore`       | Pfade der Werkzeuge                                         |

> **Wichtig:** Ein Backup im selben lokalen Volume wie die Datenbank schützt nicht vor Plattenverlust. Für den Ernstfall `BACKUP_DRIVER=s3` oder `sftp` auf ein anderes System verwenden. Nach einer Master-Key-Rotation den alten Schlüssel in `LORZ_MASTER_KEYS` behalten, bis alle damit verschlüsselten Backups abgelaufen sind.

## Bedienung

- **Admin → System → Datenbank-Backups**: Backup anstoßen, Status sehen, **Prüfen** (Download, Prüfsumme, Entschlüsselung, `pg_restore --list` – ohne eine Datenbank anzufassen).
- CLI:

```bash
lorz backup:create
lorz backup:list
lorz backup:verify <id>
# Wiederherstellen in eine neue, leere Datenbank (empfohlen):
createdb lorzobase_restore
lorz backup:restore <id> --target postgres://user:pass@host:5432/lorzobase_restore
# Danach DATABASE_URL auf die wiederhergestellte Datenbank umstellen und neu starten.
```

Ein Restore in die **laufende** Datenbank wird verweigert. Nur mit gestopptem Server und `--overwrite-current --clean` möglich. Der Restore läuft in einer einzigen Transaktion: Bei einem Fehler bleibt die Zieldatenbank unverändert.

Wiederherstellungen gibt es bewusst nicht über die Web-Oberfläche.

## Nicht enthalten

- **Dateien** der Storage-Buckets: Bei S3/R2/B2 die Versionierung bzw. Replikation des Anbieters nutzen; beim lokalen Treiber das Volume `/data/storage` mit sichern (z. B. `restic`).
- Point-in-Time-Recovery (WAL-Archivierung): Dafür ist ein PostgreSQL-seitiges Werkzeug wie `pgBackRest` oder `WAL-G` vorgesehen; LorzoBase nimmt das nicht selbst in die Hand.
