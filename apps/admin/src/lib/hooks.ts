import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Page } from "./api";

export function useQuery<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const load = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    setError(null);
    try {
      setData(await api<T>(path));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, error, loading, reload: load };
}

/** Cursor-paginated list with debounced search. */
export function usePagedList<T>(base: string, search: string) {
  const [items, setItems] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef(0);

  const fetchPage = useCallback(
    async (after: string | null, replace: boolean) => {
      const my = ++seq.current;
      setLoading(true);
      setError(null);
      const sep = base.includes("?") ? "&" : "?";
      const params = new URLSearchParams({ limit: "50" });
      if (search) params.set(base.includes("/audit") ? "action" : "q", search);
      if (after) params.set("cursor", after);
      try {
        const page = await api<Page<T>>(`${base}${sep}${params}`);
        if (my !== seq.current) return;
        setItems((prev) => (replace ? page.items : [...prev, ...page.items]));
        setCursor(page.nextCursor);
      } catch (e) {
        if (my === seq.current) setError(e);
      } finally {
        if (my === seq.current) setLoading(false);
      }
    },
    [base, search],
  );

  useEffect(() => {
    const h = setTimeout(() => void fetchPage(null, true), 250);
    return () => clearTimeout(h);
  }, [fetchPage]);

  return {
    items,
    loading,
    error,
    hasMore: cursor !== null,
    loadMore: () => cursor && fetchPage(cursor, false),
    reload: () => fetchPage(null, true),
  };
}
