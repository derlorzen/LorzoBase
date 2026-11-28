# Benchmarks

Reproduzierbar mit `benchmarks/seed.ts` (Datenerzeugung) und `benchmarks/load.ts` (autocannon). Rohdaten: `results/RESULTS.md` (Ausgabe des Lastskripts).

## Vorgehen

```bash
# 1. LorzoBase einmal starten (Bootstrap + Migrationen), dann:
BENCH_DATABASE_URL=postgres://postgres:…@localhost/lorz_bench BENCH_ROLE_PREFIX=lorz_bench \
  pnpm bench:seed -- --rows 1000000 --tenants 200
# 2. Server mit Benchmark-Exposure starten (RATE_LIMIT_PER_MINUTE=0, NODE_ENV=production, Bundle):
LORZ_DATA_API_CONFIG=benchmarks/data-api.bench.json node apps/server/dist/main.mjs
# 3. Last erzeugen:
BENCH_URL=http://localhost:3000 BENCH_PID=<pid> BENCH_DATABASE_URL=… \
  pnpm bench:load -- --connections 10,100,1000 --duration 20 --label "1M rows"
```

Zugriffsmuster: Jeder Request authentifiziert sich mit einem **anderen Mandanten-API-Key** (Round-Robin), RLS ist aktiv. Szenarien: neueste 50 Einträge, gefilterte Abfrage (Status + Bereich), Keyset-Pagination, Health als Baseline.

## Testumgebung (wichtig für die Einordnung)

Cloud-Container, **4 vCPU** (Intel Xeon @ 2,10 GHz, geteilt), 16 GB RAM, Linux x64, Node 22.23. Server, PostgreSQL 16 und der Lastgenerator liefen **auf denselben 4 vCPU**. Die Werte sind deshalb eine Untergrenze. ARM64/Ampere-A1-Messungen stehen noch aus.

## Ergebnisse (28.11.2026, gebündelter Server, `DB_POOL_MAX=20`)

| Datensätze | Szenario     | 10 VU req/s · p99 | 100 VU req/s · p99 | 1000 VU req/s · p99 | Fehler | Peak RSS |
| ---------- | ------------ | ----------------- | ------------------ | ------------------- | ------ | -------- |
| 100.000    | neueste 50   | 1.747 · 14 ms     | 1.402 · 104 ms     | 1.364 · 838 ms      | 0      | 160 MB   |
| 100.000    | gefiltert    | 1.659 · 12 ms     | 1.308 · 106 ms     | 1.226 · 2,4 s       | 0      | 160 MB   |
| 1.000.000  | neueste 50   | 1.877 · 13 ms     | 1.550 · 90 ms      | 1.423 · 1,4 s       | 0      | 160 MB   |
| 1.000.000  | Keyset-Seite | 1.898 · 10 ms     | 2.124 · 71 ms      | 1.612 · 1,1 s       | 0      | 161 MB   |
| 10.000.000 | neueste 50   | 2.200 · 13 ms     | 1.791 · 75 ms      | 1.500 · 746 ms      | 0      | 162 MB   |
| 10.000.000 | gefiltert    | 822 · 22 ms       | 878 · 153 ms       | 727 · 2,9 s         | 0      | 162 MB   |
| 10.000.000 | Keyset-Seite | 1.891 · 11 ms     | 2.189 · 72 ms      | 1.869 · 1,6 s       | 0      | 164 MB   |

- **Leerlauf:** 93–105 MB RSS, 0 % CPU; Container-Speicher (cgroup) ~40 MiB.
- **Skalierung mit Datenmenge:** Der Durchsatz bleibt von 100k bis 10M Zeilen konstant (Index `(tenant_id, created_at desc, id desc)` und automatisches Tenant-Prädikat).
- **Optimierungseffekt:** Ohne Tenant-Prädikat (nur RLS mit `= ANY(array)`) erreichte „neueste 50“ bei 1M Zeilen 479 req/s (Query 18,7 ms). Mit Prädikat sind es 1.877 req/s (Query 0,37 ms).
- **Engpass:** Bei 1.000 VU ist ein einzelner Node-Prozess CPU-gebunden (~95–110 % eines Kerns). Die Latenz steigt durch Warteschlangen, nicht durch Fehler. Mehr Durchsatz liefern mehrere API-Instanzen (`LORZ_MODE=api`).
- **„gefiltert“** ist datenbankgebunden (Bereichsfilter `qty` ohne passenden Index). Mit realen Abfragen gehört ein passender Index dazu.
- **Health bei 1.000 VU:** 578–966 Socket-Fehler (Verbindungsaufbau-Timeouts des Lastgenerators auf demselben Host bei ~13k req/s). Bei den Datenszenarien traten keine Fehler auf.
