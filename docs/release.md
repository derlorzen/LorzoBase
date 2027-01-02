# Freigabe und unabhängige Prüfung

## Aktueller Stand

Quellstand 1.0.0-rc.1. Die Etappen 0.8 und 0.9 sind Entwicklungsschritte im Changelog. Die Versionsnummer im Quellcode belegt keine Veröffentlichung. Die [Release-Liste](https://github.com/derlorzen/LorzoBase/releases) enthält die verfügbaren Versionen.

| Nachweis            | Prüfung                                                                                                                                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Einsteiger          | Drei unabhängige Personen starten die [Demo](../examples/clubs/README.md) mit einem leeren Arbeitsverzeichnis. Dauer bis zur ersten sichtbaren Zeile, Betriebssystem und Stellen mit Hilfebedarf erfassen. Offen.                   |
| Automatisierung     | Am freizugebenden Commit müssen Lint, Typen, Modulgrenzen, Tests, Client-Installation, Browser, Abhängigkeiten, Secrets, Workflows, Container, Persistenz und beide Wiederanlaufjobs erfolgreich sein.                              |
| Plattform           | [Messprotokoll](../benchmarks/recovery.md) mit GitHub-Runnern vorhanden. Auf einem separaten Oracle A1 mit zwei Testclustern [wiederholen](operations/recovery.md). Den Commit, die Rohdaten und die Hardware dokumentieren. Offen. |
| Unabhängige Prüfung | Externe Beurteilung und Nachprüfung der Korrekturen am Freigabestand stehen aus.                                                                                                                                                    |
| Vertrieb            | Berechtigung und tatsächliche Installierbarkeit der beiden npm-Pakete, öffentliche Dokumentationsadresse und Rückmeldungen zu Fremdinstallationen separat bestätigen.                                                               |

## Auftrag für die externe Prüfung

Der Prüfer erhält einen festen Commit, Architektur- und Betriebsdokumentation und isolierte Testdaten. Keine produktiven Zugangsdaten. Im Umfang liegen Identitäten, Sitzungen und MFA, Rollen und Mandantengrenzen, PostgreSQL-Richtlinien, API-Schlüssel, Datei- und Backupzugriffe, Schlüsselverwaltung, Migrationswerkzeuge, MCP, Hintergrundjobs, Container und Lieferkette. Grenzen und ausgeschlossene Module ausdrücklich benennen. Vertrauliche Hinweise über den [Sicherheitskontakt](../SECURITY.md) melden.

Vor dem stabilen Tag die betroffene Version, Prüfstelle, Datum, Umfang, Restrisiken und bestätigte Nachprüfungen dokumentieren. Nur eine freigegebene Zusammenfassung veröffentlichen. Die automatisierten Checks ersetzen diese Beurteilung nicht.

## Auslieferung

1. Änderungen und [API-Diff](api/stability.md) prüfen. Vor einem Update bisheriges Image und Schlüssel sichern und ein Backup testweise einspielen. Bei Problemen den vorherigen Stand auf der geprüften Kopie wiederherstellen und erst nach Abnahme den Traffic umstellen.
2. Nach dem Merge den erfolgreichen CI-Lauf auf main abwarten. Der manuelle Workflow **Release** prüft Commit, Paketversion und Changelog. Er legt Tag und GitHub-Release an und startet die Containerveröffentlichung. Ein RC erhält nur seine exakte Image-Version. Die stabilen Tags bleiben unverändert. Bei einem Fehler im Image-Job den Job wiederholen und das Image auf beiden Architekturen prüfen.
3. Für eine autorisierte npm-Veröffentlichung den exakten Tag sauber auschecken, eine lokale Testdatenbank und Chromium bereitstellen. Erst `scripts/release-clients.sh` ausprobieren. Dann mit einem für beide Pakete berechtigten npm-Konto und `--publish` freigeben. RCs erhalten den Tag next. Ein neues Projekt mit beiden exakten Registry-Versionen installieren und die Demo dort prüfen.
4. Zum Veröffentlichen des Handbuchs in GitHub Pages die Quelle GitHub Actions wählen. Den manuellen Workflow **Publish handbook** auf main starten. Die angezeigte Adresse sowie Suche und Unterseiten prüfen und erst danach den Link im Repository aktualisieren. Die PR-Vorschau bleibt als separater Download verfügbar.
