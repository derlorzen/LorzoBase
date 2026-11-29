import type { LorzClient, RealtimeMessage, StoredObject, User } from "@lorzobase/sdk";
import {
  createContext,
  createElement,
  type DependencyList,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * React bindings for @lorzobase/sdk. No cache library: every hook owns its state, ignores
 * stale responses and re-runs when its dependencies or the active tenant change.
 */

const ClientContext = createContext<LorzClient | null>(null);

export function LorzProvider({ client, children }: { client: LorzClient; children?: ReactNode }) {
  return createElement(ClientContext.Provider, { value: client }, children);
}

export function useLorz(): LorzClient {
  const c = useContext(ClientContext);
  if (!c) throw new Error("@lorzobase/react: wrap your app in <LorzProvider client={…}>");
  return c;
}

/* ------------------------------------------------------------------ tenant */

/** Active tenant of the client; switching re-runs every useQuery of the tree. */
export function useTenant(): { tenantId: string | null; switchTenant: (id: string | null) => void } {
  const client = useLorz();
  const tenantId = useSyncExternalStore(
    (cb) => client.tenants.onSwitch(cb),
    () => client.tenants.active,
    () => client.tenants.active,
  );
  const switchTenant = useCallback((id: string | null) => client.tenants.switch(id), [client]);
  return { tenantId, switchTenant };
}

/* ------------------------------------------------------------------ query */

export interface QueryState<T> {
  data: T | undefined;
  error: Error | null;
  /** True while the first result (or a result after a dependency change) is loading. */
  loading: boolean;
  /** True while any request is running, including background refetches. */
  fetching: boolean;
  refetch: () => Promise<void>;
}

/**
 * Runs `fn` and keeps its result. Re-runs when `deps` or the active tenant change;
 * responses of outdated runs are dropped.
 *
 * ```ts
 * const { data } = useQuery((c) => c.from<Item>("items").select("*").order("name"), []);
 * ```
 */
export function useQuery<T>(
  fn: (client: LorzClient) => PromiseLike<T>,
  deps: DependencyList,
  opts: { enabled?: boolean } = {},
): QueryState<T> {
  const client = useLorz();
  const { tenantId } = useTenant();
  const enabled = opts.enabled ?? true;
  const [state, setState] = useState<{
    data: T | undefined;
    error: Error | null;
    loading: boolean;
    fetching: boolean;
  }>({
    data: undefined,
    error: null,
    loading: enabled,
    fetching: enabled,
  });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (reset: boolean) => {
      const id = ++seq.current;
      setState((s) => ({ ...s, loading: reset || s.data === undefined, fetching: true }));
      try {
        const data = await fnRef.current(client);
        if (mounted.current && id === seq.current)
          setState({ data, error: null, loading: false, fetching: false });
      } catch (err) {
        if (mounted.current && id === seq.current)
          setState((s) => ({
            data: s.data,
            error: err instanceof Error ? err : new Error(String(err)),
            loading: false,
            fetching: false,
          }));
      }
    },
    [client],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps are supplied by the caller
  useEffect(() => {
    if (!enabled) {
      seq.current++;
      setState((s) => ({ ...s, loading: false, fetching: false }));
      return;
    }
    void run(true);
  }, [run, enabled, tenantId, ...deps]);

  const refetch = useCallback(() => run(false), [run]);
  return { ...state, refetch };
}

/* ------------------------------------------------------------------ session */

export interface SessionState {
  user: User | null;
  session: { id: string; expiresAt: string } | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

/** Current user and session; updates after signIn/signOut through the same client. */
export function useSession(): SessionState {
  const client = useLorz();
  const q = useQuery((c) => c.auth.getSession(), []);
  const { refetch } = q;
  useEffect(() => client.auth.onChange(() => void refetch()), [client, refetch]);
  return {
    user: q.data?.user ?? null,
    session: q.data?.session ?? null,
    loading: q.loading,
    error: q.error,
    refresh: refetch,
  };
}

/* ------------------------------------------------------------------ realtime */

/**
 * Subscribes to realtime channels while the component is mounted. The latest `onMessage`
 * is always used, so it does not need to be memoised; the subscription only restarts
 * when the channel list changes.
 */
export function useRealtime(
  channels: string[],
  onMessage: (m: RealtimeMessage) => void,
  opts: { enabled?: boolean; onError?: (err: unknown) => void } = {},
): void {
  const client = useLorz();
  const handler = useRef(onMessage);
  handler.current = onMessage;
  const onError = useRef(opts.onError);
  onError.current = opts.onError;
  const key = channels.join("\n");
  const enabled = (opts.enabled ?? true) && channels.length > 0;
  useEffect(() => {
    if (!enabled) return;
    const sub = client.realtime.subscribe(key.split("\n"), (m) => handler.current(m), {
      onError: (e) => onError.current?.(e),
    });
    return () => sub.close();
  }, [client, key, enabled]);
}

/**
 * useQuery that refetches when a message arrives on one of `channels` (bursts are merged
 * into one refetch per `debounceMs`).
 */
export function useLiveQuery<T>(
  fn: (client: LorzClient) => PromiseLike<T>,
  channels: string[],
  deps: DependencyList,
  opts: { enabled?: boolean; debounceMs?: number } = {},
): QueryState<T> {
  const q = useQuery(fn, deps, opts);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const { refetch } = q;
  useRealtime(
    channels,
    () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void refetch(), opts.debounceMs ?? 100);
    },
    { enabled: opts.enabled ?? true },
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  return q;
}

/* ------------------------------------------------------------------ mutations */

export interface MutationState<A extends unknown[], T> {
  mutate: (...args: A) => Promise<T>;
  data: T | undefined;
  error: Error | null;
  pending: boolean;
  reset: () => void;
}

/** Wraps an async action with pending/error state (e.g. insert, invoke, rpc). Errors are also re-thrown. */
export function useMutation<A extends unknown[], T>(
  fn: (client: LorzClient, ...args: A) => PromiseLike<T>,
): MutationState<A, T> {
  const client = useLorz();
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [state, setState] = useState<{ data: T | undefined; error: Error | null; pending: boolean }>({
    data: undefined,
    error: null,
    pending: false,
  });
  const mutate = useCallback(
    async (...args: A) => {
      setState((s) => ({ ...s, pending: true, error: null }));
      try {
        const data = await fnRef.current(client, ...args);
        setState({ data, error: null, pending: false });
        return data;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setState((s) => ({ ...s, error, pending: false }));
        throw error;
      }
    },
    [client],
  );
  const reset = useCallback(() => setState({ data: undefined, error: null, pending: false }), []);
  return useMemo(() => ({ ...state, mutate, reset }), [state, mutate, reset]);
}

/** Upload helper: `const { mutate: upload, pending } = useUpload("avatars")`. */
export function useUpload(bucket: string) {
  return useMutation(
    (
      c,
      path: string,
      body: Blob | ArrayBuffer | Uint8Array | string,
      opts?: { contentType?: string; upsert?: boolean },
    ): Promise<StoredObject> => c.storage.upload(bucket, path, body, opts),
  );
}
