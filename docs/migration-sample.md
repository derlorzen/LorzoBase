# Synthetic example · no live project data

# Supabase → LorzoBase: Kompatibilitätsbericht

Erstellt: 2027-01-01T00:00:00Z · Quelle: sample_clubs (PostgreSQL 17 (synthetic), 0.0 MB) · Analyse ausschließlich lesend

| Kategorie                    | Anzahl |
| ---------------------------- | ------ |
| Automatisch migrierbar       | 1      |
| Mit Adapter migrierbar       | 1      |
| Manuelle Anpassung notwendig | 1      |
| Nicht unterstützt            | 1      |

## Automatisch migrierbar

| Bereich | Element       | Hinweis                   |
| ------- | ------------- | ------------------------- |
| schema  | public.duties | Standard PostgreSQL table |

## Mit Adapter migrierbar

| Bereich   | Element | Hinweis                                    |
| --------- | ------- | ------------------------------------------ |
| extension | pg_cron | Enable supabase-db and review the schedule |

## Manuelle Anpassung notwendig

| Bereich | Element        | Hinweis                            |
| ------- | -------------- | ---------------------------------- |
| auth    | MFA enrollment | Users must re-enroll their factors |

## Nicht unterstützt

| Bereich   | Element    | Hinweis                                |
| --------- | ---------- | -------------------------------------- |
| extension | pg_graphql | Replace GraphQL calls before switching |
