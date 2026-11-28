# ADR 0005: SQL-first-Migrationen, Drizzle optional

- Status: angenommen · Datum: 2026-11-28

## Kontext

RLS-Policies, SECURITY-DEFINER-Funktionen, Trigger, Partitionierung und Grants sind der Kern der Sicherheit und lassen sich mit ORM-Generatoren nicht vollständig und prüfbar abbilden.

## Entscheidung

- Migrationen sind nummerierte SQL-Dateien je Modul (`NNNN_name.sql`), ausgeführt als Owner-Rolle.
- Der Runner nutzt einen Advisory-Lock, eine Transaktion pro Migration, SHA-256-Prüfsummen (geänderte, bereits angewandte Migrationen brechen ab) und Downgrade-Schutz (unbekannte angewandte Migrationen brechen ab).
- Rollenplatzhalter `${role.auth}` usw. werden beim Ausführen ersetzt.
- Drizzle steht Anwendungsmodulen über `drizzleFor(client)` zur Verfügung – innerhalb des RLS-Kontexts.

## Konsequenzen

- Sicherheitsrelevantes SQL ist reviewbar und getestet.
  − Typen für Kernmodule werden von Hand gepflegt.
