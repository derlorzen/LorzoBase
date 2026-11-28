# ADR 0003: Modularer Monolith mit technisch erzwungenen Grenzen

- Status: angenommen · Datum: 2026-11-28

## Entscheidung

- Ein Prozess, jedes Modul ein pnpm-Paket mit genau einem öffentlichen Einstiegspunkt.
- `dependency-cruiser` (CI) verbietet Zyklen, Deep-Imports in fremde Pakete, Imports aus `apps/`, nicht deklarierte Workspace-Abhängigkeiten, Abhängigkeiten von `core`/`config` auf Feature-Module und Server-Code im SDK.
- Module werden über `LORZ_MODULES` aktiviert; `LORZ_MODE=api|worker|all` trennt Prozessrollen.

## Konsequenzen

- Später auslagerbar, ohne Aufrufer zu ändern (Paket-API bleibt Vertrag).
  − Gemeinsame Typen müssen bewusst in `core` liegen.
