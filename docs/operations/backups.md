# Backups und Restore

[Zwei-Server-Test mit Anmeldung und verschlüsselter Datei](recovery.md)

LorzoBase sichert die Datenbank logisch mit `pg_dump` (Custom-Format, komprimiert) **und die Storage-Dateien**, beides zum selben Zeitpunkt, und legt alles über einen Storage-Treiber ab: lokal, S3-kompatibel, FTP/FTPS oder SFTP. Ein **Restore-Test** spielt Backups automatisch in eine Wegwerf-Datenbank ein und vergleicht das Ergebnis. Das Docker-Image enthält `pg_dump`/`pg_restore` (PostgreSQL 17, kompatibel mit Servern bis Version 17).

Für Wiederherstellung auf eine bestimmte Minute (Point-in-Time-Recovery) siehe [PITR](pitr.md).

## Ablauf eines Backups

1. **Konsistenzmarke**: Eine Verbindung öffnet eine Lesetransaktion und exportiert ihren Snapshot (`pg_export_snapshot()`). In diesem Snapshot werden die **genauen Zeilenzahlen** aller Tabellen und die **Liste der Storage-Objekte** (Manifest) erfasst.
2. `pg_dump --snapshot=…` sichert exakt denselben Stand – Zeilenzahlen, Dateiliste und Dump passen zusammen. Die Verbindung nutzt `DATABASE_URL`; das Passwort wird über `PGPASSWORD` übergeben, nie auf der Kommandozeile (nicht in `ps` sichtbar) und nie geloggt.
3. **Prüfung**: `pg_restore --list` muss das Archiv lesen können; Anzahl der Einträge und PostgreSQL-Version werden gespeichert.
4. **Verschlüsselung** (Standard, sobald `LORZ_MASTER_KEYS` gesetzt ist): AES-256-GCM mit eigenem Datenschlüssel, der mit dem Master-Key verpackt wird – wie bei Storage und Secrets.
5. Die Datei wird abgelegt (Schlüssel `_backups/db/<uuid>`); SHA-256 und Größe stehen in `lorz.backups` und in einer **Wiederherstellungsdatei** daneben (`_backups/recovery/<uuid>`, die neueste zusätzlich unter `_backups/recovery/00000000-0000-0000-0000-000000000000`). Sie enthält alles, was ohne die ursprüngliche Datenbank zum Entschlüsseln und Zurückspielen nötig ist, aber keine Geheimnisse: Der Datenschlüssel ist mit dem Master-Key verpackt.
6. **Dateien** (`BACKUP_FILES`, Standard an): Jede Datei aus dem Manifest wird in den Backup-Speicher kopiert (`_bfiles/<treiber>/<uuid>`) – **inkrementell**: Storage-Schlüssel ändern sich nie (jeder Upload schreibt einen neuen), deshalb wird jede Datei nur einmal kopiert und von allen Backups geteilt, die sie enthalten. Verschlüsselte Dateien bleiben verschlüsselt; die Schlüssel stecken im Datenbank-Dump.
7. **Aufbewahrung**: nur die neuesten `BACKUP_KEEP` erfolgreichen Backups bleiben erhalten. Kopien von Dateien, die kein verbleibendes Backup mehr enthält, werden gelöscht.

**Konsistenzfenster:** Gelöschte Dateien entfernt die Speicherbereinigung erst nach `STORAGE_GC_GRACE_SECONDS` (Standard 1 Stunde). So findet ein laufendes Backup alle Dateien seines Snapshots, auch wenn sie inzwischen gelöscht wurden. Fehlt trotzdem eine Datei, steht das im Backup (`missing`) und der Restore-Test schlägt an.

Jeder Lauf erscheint im Audit-Log (`backup.created` / `backup.failed`).

## Konfiguration

| Variable                          | Standard                      | Bedeutung                                                               |
| --------------------------------- | ----------------------------- | ----------------------------------------------------------------------- |
| `BACKUP_DRIVER`                   | `local`                       | `local`, `s3`, `ftp`, `sftp` (Treiber wie bei Storage)                  |
| `BACKUP_CRON`                     | –                             | UTC-Zeitplan, z. B. `15 3 * * *`; benötigt das Modul `jobs`             |
| `BACKUP_KEEP`                     | `7`                           | Anzahl aufbewahrter Backups                                             |
| `BACKUP_ENCRYPT`                  | an, wenn Master-Key vorhanden | Verschlüsselung                                                         |
| `BACKUP_TIMEOUT_SECONDS`          | `3600`                        | Abbruch langer Läufe                                                    |
| `BACKUP_FILES`                    | `true`                        | Storage-Dateien mitsichern                                              |
| `BACKUP_RESTORE_TEST_CRON`        | –                             | UTC-Zeitplan für Restore-Tests des neuesten Backups, z. B. `30 4 * * 0` |
| `STORAGE_GC_GRACE_SECONDS`        | `3600`                        | Schonfrist, bevor Blobs gelöschter Dateien entfernt werden              |
| `PG_DUMP_PATH`, `PG_RESTORE_PATH` | `pg_dump`, `pg_restore`       | Pfade der Werkzeuge                                                     |

> **Wichtig:** Ein Backup im selben lokalen Volume wie die Datenbank schützt nicht vor Plattenverlust. Für den Ernstfall `BACKUP_DRIVER=s3` oder `sftp` auf ein anderes System verwenden. Nach einer Master-Key-Rotation den alten Schlüssel in `LORZ_MASTER_KEYS` behalten, bis alle damit verschlüsselten Backups abgelaufen sind.

## Bedienung

- **Admin → System → Datenbank-Backups**: Backup anstoßen, Status mit Tabellen, Zeilen und Dateien sehen, **Prüfen** (Download, Prüfsumme, Entschlüsselung, `pg_restore --list` – ohne eine Datenbank anzufassen) und **Restore testen**.
- CLI:

```bash
lorz backup:create
lorz backup:list
lorz backup:verify <id>
lorz backup:test-restore <id|latest>     # Exit-Code 1 bei Abweichungen – für eigenes Monitoring
# Wiederherstellen in eine neue, leere Datenbank (empfohlen):
createdb lorzobase_restore
lorz backup:restore <id> --target postgres://user:pass@host:5432/lorzobase_restore
# DATABASE_URL auf die wiederhergestellte Datenbank umstellen, dann die Dateien zurückholen:
lorz backup:restore-files <id>           # kopiert nur fehlende Dateien zurück
```

Ein Restore in die **laufende** Datenbank wird verweigert. Nur mit gestopptem Server und `--overwrite-current --clean` möglich. Der Restore läuft in einer einzigen Transaktion: Bei einem Fehler bleibt die Zieldatenbank unverändert.

Wiederherstellungen gibt es bewusst nicht über die Web-Oberfläche.

### Wenn die Datenbank verloren ist

Nötig sind nur der Backup-Speicher und die `.env`, vor allem `LORZ_MASTER_KEYS`, `LORZ_DB_ROLE_SECRET`, `AUTH_SECRET`, `BACKUP_*` und die Zugangsdaten des Speichers. **Die `.env` deshalb getrennt vom Server aufbewahren.** Der Datenbankname (bzw. `LORZ_DB_ROLE_PREFIX`) muss gleich bleiben, weil die Rollen danach heißen.

```bash
# 1. LorzoBase mit leerer Datenbank und alter .env einmal starten (legt Rollen und Tabellen an), dann:
lorz backup:import latest                # oder die UUID aus _backups/db/<uuid>
lorz backup:verify <id>
# 2. In eine zweite, leere Datenbank zurückspielen:
createdb lorzobase_restore
lorz backup:restore <id> --target postgres://user:pass@host:5432/lorzobase_restore
# 3. DATABASE_URL auf lorzobase_restore umstellen und LORZ_DB_ROLE_PREFIX auf den alten Präfix setzen, dann:
lorz backup:import latest                # der zurückgespielte Katalog kennt dieses Backup noch nicht als fertig
lorz backup:restore-files <id>
```

Backups aus Versionen vor dieser Änderung erhalten ihre Wiederherstellungsdatei automatisch mit dem nächsten erfolgreichen Backup. Am besten direkt nach dem Update eines anstoßen.

## Restore-Test

Ein Backup, das nie eingespielt wurde, ist nur eine Hoffnung. Der Restore-Test (Admin, CLI oder automatisch mit `BACKUP_RESTORE_TEST_CRON`):

1. lädt das Backup, prüft Prüfsumme und entschlüsselt es,
2. legt eine **neue Datenbank** `lorz_restoretest_…` auf demselben Server an und spielt das Backup mit `pg_restore --single-transaction --exit-on-error` ein,
3. vergleicht die **Zeilenzahl jeder Tabelle** mit den beim Backup im Snapshot erfassten Zahlen (exakt, nicht geschätzt),
4. liest bis zu 20 zufällige **Dateien** aus dem Backup-Speicher zurück und prüft Größe und (bei unverschlüsselten Dateien) SHA-256,
5. löscht die Testdatenbank wieder. Die Live-Datenbank wird nie angefasst.

Das Ergebnis steht am Backup (`restore_test`) und im Audit-Log (`backup.restore_tested`). Voraussetzung: Der `DATABASE_URL`-Benutzer darf Datenbanken anlegen (`CREATEDB`); die Rollen existieren bereits im selben Cluster. Ist er kein Superuser, müssen alle Erweiterungen „trusted“ sein (z. B. `pgcrypto`) – sonst scheitert der Test genauso, wie es ein echter Restore täte.

## Grenzen

- Backups sind **logisch** und zeigen den Stand zum Zeitpunkt des Backups. Wer Daten bis zur letzten Minute zurückholen muss, ergänzt [PITR mit pgBackRest oder WAL-G](pitr.md).
- Die Zeilenzählung liest jede Tabelle einmal vollständig; bei sehr großen Datenbanken verlängert das den Lauf.
- Backup-Speicher und Live-Storage sollten auf **verschiedenen Systemen** liegen – sonst schützt die Dateisicherung nicht vor Datenträgerverlust.
