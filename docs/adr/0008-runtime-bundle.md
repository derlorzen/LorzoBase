# ADR 0008: Gebündelter Server im Container, Biome statt ESLint/Prettier, TypeScript 6

- Status: angenommen · Datum: 2026-11-28

## Entscheidung

- Produktion: esbuild bündelt den Server (ESM, minifiziert) → Image ohne `node_modules`, ohne Paketmanager, non-root, read-only-FS-tauglich. Gemessen: ~0,4–0,6 s Start, ~93–113 MB RSS im Leerlauf.
- Lint/Format: Biome (eine Abhängigkeit statt ~100).
- TypeScript 6.0 bis TS 7 (nativ) im Ökosystem (tsx, Vite-Plugins) etabliert ist.

## Konsequenzen

− Abhängigkeiten mit dynamischen Dateizugriffen müssen beim Bündeln geprüft werden (Container-Smoke-Test in CI).
