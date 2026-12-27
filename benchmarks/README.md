# Benchmarks

Reproduzierbar mit `benchmarks/seed.ts` (Datenerzeugung) und `benchmarks/load.ts` (autocannon). Rohdaten aller Läufe: `results/RESULTS.md` (Ausgabe des Lastskripts).

## Vorgehen

```bash
# 1. LorzoBase einmal starten (Bootstrap + Migrationen), dann:
BENCH_DATABASE_URL=postgres://postgres:…@localhost/lorz_bench BENCH_ROLE_PREFIX=lorz_bench \
  pnpm bench:seed -- --rows 1000000 --tenants 200
# 2. Server mit Benchmark-Exposure starten (RATE_LIMIT_PER_MINUTE=0, DB_POOL_MAX=20, NODE_ENV=production, Bundle):
LORZ_DATA_API_CONFIG=benchmarks/data-api.bench.json LORZ_MIGRATIONS_ROOT=apps/server/dist/migrations \
  node --max-old-space-size=192 --max-semi-space-size=16 apps/server/dist/main.mjs
# 3. Last erzeugen – erst lesen, dann getrennt schreiben (Einfügungen verändern den Bestand):
BENCH_URL=http://localhost:3000 BENCH_PID=<pid> BENCH_DATABASE_URL=… \
  pnpm bench:load -- --connections 10,100,1000 --duration 6 --repeat 3 --label "1M rows"
BENCH_URL=… BENCH_PID=… pnpm bench:load -- --connections 10,100,1000 --duration 6 --scenarios insert
```

- Jeder Request authentifiziert sich mit einem **anderen Mandanten-API-Key**, RLS ist aktiv.
- Vor der Messung prüft das Skript je Szenario eine Antwort (Status und Zeilenzahl).
- Jede Zelle wird nach kurzem Aufwärmen dreimal gemessen, in abwechselnden Runden. Angegeben ist der Lauf mit dem mittleren Durchsatz; die Spannweite steht in den Rohdaten.

## Testumgebung

Cloud-VM, **4 vCPU** (Intel Xeon @ 2,10 GHz, geteilt), 16 GB RAM, Linux x64, Node 22.23, PostgreSQL 16 mit Standardwerten (128 MB `shared_buffers`, `fsync` an). Server, PostgreSQL und Lastgenerator teilten sich **dieselben 4 vCPU**. ARM64-Messungen stehen noch aus.

## Ergebnisse 0.7.2 (27.12.2026, Server direkt auf dem Host)

Anfragen pro Sekunde · p99. In allen Läufen 0 Fehler.

| Datensätze | Szenario              | 10 Verbindungen | 100 Verbindungen | 1.000 Verbindungen |
| ---------- | --------------------- | --------------- | ---------------- | ------------------ |
| 100.000    | neueste 50            | 2.433 · 8 ms    | 1.532 · 86 ms    | 1.364 · 762 ms     |
| 100.000    | nächste Seite, Cursor | 1.901 · 9 ms    | 1.335 · 103 ms   | 1.129 · 2,7 s      |
| 100.000    | eine Zeile per ID     | 2.222 · 8 ms    | 1.601 · 82 ms    | 1.390 · 2,2 s      |
| 100.000    | gefiltert             | 1.678 · 10 ms   | 1.404 · 91 ms    | 1.188 · 2,5 s      |
| 100.000    | eine Zeile einfügen   | 2.411 · 8 ms    | 2.586 · 60 ms    | 2.163 · 1,7 s      |
| 1.000.000  | neueste 50            | 2.200 · 8 ms    | 1.769 · 74 ms    | 1.388 · 755 ms     |
| 1.000.000  | nächste Seite, Cursor | 1.719 · 9 ms    | 1.546 · 93 ms    | 1.180 · 2,5 s      |
| 1.000.000  | eine Zeile per ID     | 2.140 · 8 ms    | 1.893 · 72 ms    | 1.392 · 2,3 s      |
| 1.000.000  | gefiltert             | 1.011 · 17 ms   | 955 · 133 ms     | 758 · 2,8 s        |
| 1.000.000  | eine Zeile einfügen   | 2.592 · 8 ms    | 2.502 · 63 ms    | 2.268 · 1,7 s      |
| 10.000.000 | neueste 50            | 2.615 · 6 ms    | 2.565 · 59 ms    | 1.848 · 2,3 s      |
| 10.000.000 | nächste Seite, Cursor | 1.853 · 9 ms    | 1.726 · 107 ms   | 1.264 · 2,3 s      |
| 10.000.000 | eine Zeile per ID     | 2.070 · 8 ms    | 1.808 · 74 ms    | 1.442 · 2,2 s      |
| 10.000.000 | gefiltert             | 793 · 22 ms     | 852 · 169 ms     | 667 · 2,7 s        |
| 10.000.000 | eine Zeile einfügen   | 2.312 · 9 ms    | 2.764 · 51 ms    | 2.419 · 1,7 s      |

- **Datenmenge:** Mit passendem Index sinkt der Durchsatz von 100.000 bis 10 Mio. Zeilen nicht. „Gefiltert“ hat für den Bereichsfilter `qty` absichtlich keinen Index und wird mit mehr Daten langsamer.
- **Engpass:** Bei 1.000 Verbindungen ist ein einzelner Node-Prozess CPU-gebunden, die Latenz steigt durch Warteschlangen.
- **Arbeitsspeicher des Servers (RSS):** rund 190 MB vor der Last, höchstens 221 MB.

### Vergleich mit 0.1 auf derselben Maschine

10 Mio. Zeilen, 100 Verbindungen, je zwei Durchgänge im Wechsel (Anfragen pro Sekunde):

| Szenario              | 0.1           | 0.7.2         |
| --------------------- | ------------- | ------------- |
| neueste 50            | 2.710 / 2.340 | 2.634 / 2.694 |
| nächste Seite, Cursor | 2.003 / 1.662 | 1.865 / 1.902 |
| eine Zeile per ID     | 1.868 / 1.627 | 1.719 / 1.814 |
| gefiltert             | 835 / 731     | 810 / 813     |
| eine Zeile einfügen   | 2.769 / 2.407 | 2.676 / 2.729 |

Der Durchsatz ist innerhalb der Schwankung gleich. Der Speicherbedarf des Servers ist gestiegen: vor der Last rund 190 statt 140 MB RSS.

## Release-Image mit Standard-Compose

`ghcr.io/derlorzen/lorzobase:0.7.2` und PostgreSQL 17 aus `docker-compose.yml`, 1 Mio. Zeilen:

| Speicher (wie `docker stats`)   | App    | PostgreSQL | zusammen |
| ------------------------------- | ------ | ---------- | -------- |
| Leerlauf, frische Installation  | 65 MiB | 49 MiB     | ~115 MiB |
| Höchstwert mit 100 Verbindungen | 99 MiB | 202 MiB    | 298 MiB  |

`docker stats` zählt den Node-Prozess niedriger als RSS (im Leerlauf 127 MB), weil gemeinsam genutzte Programmdateien nicht dem Container zugerechnet werden.

Durchsatz mit 100 Verbindungen: neueste 50 **1.181**, nächste Seite 1.147, eine Zeile per ID 1.349, einfügen 1.294 Anfragen pro Sekunde.

Das ist deutlich weniger als direkt auf dem Host. Die zwei wichtigsten Ursachen sind im nächsten Image behoben, siehe unten.

## Image auf Debian (nach 0.7.2, noch nicht veröffentlicht)

Gleicher Programmstand, gleiche Compose-Datei, 1 Mio. Zeilen, 100 Verbindungen, Median aus drei Läufen, direkt nacheinander gemessen. Anfragen pro Sekunde · p99:

| Szenario              | 0.7.2 (Alpine) | Debian        | Durchsatz |
| --------------------- | -------------- | ------------- | --------- |
| neueste 50            | 1.046 · 144 ms | 1.923 · 75 ms | +84 %     |
| nächste Seite, Cursor | 991 · 147 ms   | 1.678 · 90 ms | +69 %     |
| eine Zeile per ID     | 1.226 · 129 ms | 2.137 · 76 ms | +74 %     |
| eine Zeile einfügen   | 1.201 · 174 ms | 1.806 · 85 ms | +50 %     |

Mit 1.000 Verbindungen schafft das Debian-Image 1.559 (neueste 50) und 1.500 (einfügen) Anfragen pro Sekunde, ohne Fehler.

| Speicher (wie `docker stats`)      | 0.7.2 (Alpine) | Debian  |
| ---------------------------------- | -------------- | ------- |
| App, Leerlauf                      | 66 MiB         | 86 MiB  |
| App, Höchstwert 100 Verbindungen   | 99 MiB         | 150 MiB |
| App, Höchstwert 1.000 Verbindungen | –              | 172 MiB |
| App + PostgreSQL, 100 Verbindungen | 351 MiB        | 422 MiB |
| Image, Download                    | 133 MB         | 164 MB  |

Zwei Änderungen wirken zusammen („neueste 50“, Mittel aus zwei Durchgängen im Wechsel):

- **Basisimage:** Alpine 1.290, Debian 1.898 Anfragen pro Sekunde, beide mit derselben V8-Einstellung.
- **`--max-semi-space-size=16`:** Unter dem Speicherlimit von 384 MB hält V8 den Bereich für kurzlebige Objekte sehr klein und räumt ständig auf. Der feste Wert hob Alpine von 1.094 auf 1.290.

## Korrektur zu den Messungen vom 28.11.2026 (0.1)

Zwei früher veröffentlichte Szenarien waren falsch beschrieben. Die alten Zahlen stehen unverändert in den Rohdaten:

- **„keyset page 2“** schickte einen leeren Cursor und maß damit die **erste** Seite, nicht das Blättern.
- **„filtered“** lief auf Testdaten, in denen `qty` vom Mandanten abhing. Bei den meisten Mandanten traf der Filter **keine** Zeile.
