# ADR 0006: Eigene Data API statt PostgREST-Pflichtmodul

- Status: angenommen · Datum: 2026-11-28

## Entscheidung

Eigene, PostgREST-kompatible Teilmenge im Prozess mit **expliziter Freigabe** pro Tabelle/Funktion, Spalten-Allowlist (lesen/schreiben getrennt), Opt-in für anonymen Zugriff, Schutz vor Update/Delete ohne Filter, Embeddings über Fremdschlüssel (max. 3 Ebenen), Keyset-Cursor und automatischem Tenant-Prädikat (`tenantColumn`).

## Begründung

Siehe Analyse §5: geringere Ressourcen, restriktive Voreinstellung, gemeinsame Authentifizierung, vollständige Abdeckung der FridgeOS-Nutzung.

## Konsequenzen

− Nicht unterstützt (bewusst, mit klarer Fehlermeldung): Casts in `select`, JSON-Pfade, Filter auf eingebettete Ressourcen, überladene Funktionen.
