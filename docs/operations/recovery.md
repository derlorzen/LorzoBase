# Wiederanlauf auf einem zweiten PostgreSQL-Server

Der Test verwendet zwei lokale, getrennte PostgreSQL-17-Cluster. GitHub Actions führt ihn unter Linux auf x64 und ARM64 aus. Die Zusammenfassung des jeweiligen [CI-Laufs](https://github.com/derlorzen/LorzoBase/actions/workflows/ci.yml) und die Artefakte recovery-X64 und recovery-ARM64 enthalten die Messwerte.

## Test auf eigener Hardware

Nur zwei leere, entbehrliche lokale Testserver mit administrativen Testkonten verwenden. Der Test legt Datenbanken und Rollen an und löscht sie wieder. Auf einem Ampere A1 die CPU, den verfügbaren Speicher, die Volume-Konfiguration und den Commit mit dokumentieren. Node ab 22.12, pnpm laut package.json und PostgreSQL-17-Client installieren. TEST_DATABASE_URL und RECOVERY_DATABASE_URL getrennt über die lokale Umgebung setzen. Die Systemkennungen müssen verschieden sein.

```sh
pnpm install --frozen-lockfile
pnpm recovery:check
cat dist/recovery.json
```

1. Zwei Vereine mit separaten Anmeldungen und drei Diensten einrichten. Eine verschlüsselte Datei schreiben. Verschlüsseltes Backup anlegen.
2. **Beide** Verzeichnisse `_backups` und `_bfiles` übertragen. Den Schlüssel getrennt vom Speicher bereitstellen. Im Test bleibt er nur im Prozess. Die Quelldatenbank samt Testverzeichnis entfernen.
3. Metadaten importieren, Archiv prüfen, Rollen vorbereiten, in eine neue Datenbank einspielen und Dateien wiederherstellen.
4. Über HTTP anmelden. Nur der eigene Verein und genau seine zwei Zeilen dürfen sichtbar sein. Datei herunterladen und entschlüsselten Inhalt vergleichen.

Die Zeit durationMs läuft ab dem Import bis zur erfolgreichen Inhaltsprüfung. Übertragungszeit und Serverbereitstellung sind ausgeklammert. Danach folgen drei Serien mit je zehn Gruppen aus fünf parallelen authentifizierten Lesezugriffen auf die Tabelle duties. Jede Antwort muss zwei Zeilen enthalten. Pro Serie werden Durchsatz und 95. Perzentil der Laufzeit erfasst. peakRssKiB gilt für den Node-Prozess inklusive Testaufbau. Keine Produktionsprognose. Nur auf identischer Hardware mit gleichen Einstellungen vergleichen. Ein fehlgeschlagener Schritt bricht den Job ab.

Für den Ernstfall die [Betriebsanleitung](backups.md) verwenden. Der synthetische Test ersetzt keine Wiederherstellungsprobe mit dem eigenen Speicheranbieter und eigenen Schlüsselbestand.
