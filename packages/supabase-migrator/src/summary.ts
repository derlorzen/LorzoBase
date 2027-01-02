import type { AnalysisReport } from "./analyze";

/** Only counts cross the boundary. Never serialize names, paths, SQL or source metadata. */
export function countsOnly({ summary }: AnalysisReport) {
  const { auto, adapter, manual, unsupported } = summary;
  for (const count of [auto, adapter, manual, unsupported]) {
    if (!Number.isSafeInteger(count) || count < 0) throw Error("Invalid migration count");
  }
  return { auto, adapter, manual, unsupported };
}
export function sampleAnalysis(): AnalysisReport {
  return {
    generatedAt: "2027-01-01T00:00:00Z",
    source: { version: "17 (synthetic)", database: "sample_clubs", sizeBytes: 0 },
    summary: { auto: 1, adapter: 1, manual: 1, unsupported: 1 },
    findings: [
      { area: "schema", item: "public.duties", category: "auto", detail: "Standard PostgreSQL table" },
      {
        area: "extension",
        item: "pg_cron",
        category: "adapter",
        detail: "Enable supabase-db and review the schedule",
      },
      {
        area: "auth",
        item: "MFA enrollment",
        category: "manual",
        detail: "Users must re-enroll their factors",
      },
      {
        area: "extension",
        item: "pg_graphql",
        category: "unsupported",
        detail: "Replace GraphQL calls before switching",
      },
    ],
  };
}
