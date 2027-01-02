# Wiederanlauf und Lesezugriffe auf zwei Architekturen

[GitHub Actions, 2. Januar 2027](https://github.com/derlorzen/LorzoBase/actions/runs/53228905624) · Commit 5493bba · PostgreSQL 17.12 · zwei getrennte Cluster pro Job. Beide Wiederherstellungsjobs waren erfolgreich. Der übergeordnete Lauf beanstandete die Formatierung zweier Markdown-Dateien.

| Linux-Runner                                                                              | Wiederanlauf | Lesezugriffe/s in drei Serien | p95 pro Serie in ms   | Max. RSS des Testprozesses |
| ----------------------------------------------------------------------------------------- | -----------: | ----------------------------- | --------------------- | -------------------------: |
| [x64](https://github.com/derlorzen/LorzoBase/actions/runs/53228905624/job/164837019323)   |       746 ms | 402 / 510 / 546               | 22,58 / 10,67 / 9,74  |                279.192 KiB |
| [ARM64](https://github.com/derlorzen/LorzoBase/actions/runs/53228905624/job/164837019250) |     1.172 ms | 211 / 268 / 278               | 36,30 / 20,91 / 19,97 |                294.444 KiB |

Dieser frühe Lauf verwendete eine Datei. Seit dem Freigabekandidaten prüft die CI zusätzlich zwei gleichnamige Dateien in getrennten Mandanten und wiederholt den vollständigen Ablauf dreimal. Die Werte der beiden Verfahren sind getrennt auszuwerten.

Die Stoppuhr startet nach dem Kopieren der Sicherung. Sie endet nach Login, Prüfung der eigenen Mitgliedschaft, Zeilenfilterung und Vergleich des entschlüsselten Dateiinhalts. Danach lesen fünf parallele Clients insgesamt 150-mal zwei Zeilen. Alle Ergebnisse wurden geprüft.

Die Testdaten sind sehr klein. GitHub stellt unterschiedliche virtuelle Maschinen bereit. Aus der Tabelle lässt sich weder ein Geschwindigkeitsvorteil einer Prozessorfamilie noch eine Kapazitätszusage ableiten. Die ARM64-Maschine ist kein bestätigter Oracle Ampere A1. [Versuch wiederholen](../docs/operations/recovery.md).
