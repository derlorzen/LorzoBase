/** Escapes LIKE/ILIKE wildcards in user-provided search terms. */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}
