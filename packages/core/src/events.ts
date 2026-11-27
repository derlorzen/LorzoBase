import type { Logger } from "pino";

/**
 * In-process event bus for module-to-module communication.
 *
 * Delivery is best-effort and in-process only. Events that must survive restarts
 * belong in a persistent outbox (see docs/adr/0007-events-outbox.md); handlers
 * here must therefore be idempotent and must not be the sole source of truth.
 */
export interface LorzEvents {
  "user.created": { userId: string; email: string };
  "user.deleted": { userId: string };
  "tenant.created": { tenantId: string; ownerUserId: string };
  "tenant.member.added": { tenantId: string; userId: string; roleKey: string };
  "tenant.member.removed": { tenantId: string; userId: string };
  "tenant.ownership.transferred": { tenantId: string; fromUserId: string; toUserId: string };
}

type Handler<P> = (payload: P) => void | Promise<void>;

export class EventBus<E extends object = LorzEvents> {
  private handlers = new Map<keyof E, Set<Handler<unknown>>>();
  constructor(private readonly logger?: Logger) {}

  on<K extends keyof E>(event: K, handler: Handler<E[K]>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<unknown>);
    return () => set.delete(handler as Handler<unknown>);
  }

  /** Runs all handlers; a failing handler never affects the emitter or other handlers. */
  async emit<K extends keyof E>(event: K, payload: E[K]): Promise<void> {
    const set = this.handlers.get(event);
    if (!set) return;
    await Promise.all(
      [...set].map(async (h) => {
        try {
          await h(payload);
        } catch (err) {
          this.logger?.error({ err, event }, "event handler failed");
        }
      }),
    );
  }
}
