import { randomBytes } from "node:crypto";
import type { Logger } from "@lorzobase/core";

/**
 * Ephemeral realtime rooms: broadcast (fire-and-forget messages between clients) and
 * presence (who is online in a room, with a small state per client).
 *
 * Broadcasts reach members on this instance directly and other instances through Postgres
 * NOTIFY (payloads up to ~7 KB). Presence is kept per instance – with several instances,
 * clients of one room should be routed to the same instance (sticky sessions).
 */
export type PresenceMeta = Record<string, unknown> & { phx_ref: string };
export type PresenceMap = Record<string, { metas: PresenceMeta[] }>;

export interface RoomMember {
  readonly id: number;
  onBroadcast(topic: string, event: string, payload: unknown): void;
  onPresenceDiff(topic: string, joins: PresenceMap, leaves: PresenceMap): void;
}

export interface RoomLimits {
  /** Max bytes of one broadcast payload (JSON). */
  maxPayloadBytes: number;
  /** Max bytes of one presence state (JSON). */
  maxPresenceBytes: number;
}

const NOTIFY_MAX = 7_800;

export class Rooms {
  private readonly rooms = new Map<string, Map<number, { member: RoomMember; self: boolean }>>();
  private readonly presence = new Map<string, Map<number, { key: string; meta: PresenceMeta }>>();
  readonly instanceId = randomBytes(8).toString("hex");

  constructor(
    readonly limits: RoomLimits,
    private readonly notify: ((message: string) => Promise<void>) | null,
    private readonly logger: Logger,
  ) {}

  get roomCount(): number {
    return this.rooms.size;
  }

  join(topic: string, member: RoomMember, opts: { self: boolean }): void {
    let room = this.rooms.get(topic);
    if (!room) {
      room = new Map();
      this.rooms.set(topic, room);
    }
    room.set(member.id, { member, self: opts.self });
  }

  leave(topic: string, member: RoomMember): void {
    this.untrack(topic, member);
    const room = this.rooms.get(topic);
    room?.delete(member.id);
    if (room && room.size === 0) this.rooms.delete(topic);
  }

  isMember(topic: string, member: RoomMember): boolean {
    return this.rooms.get(topic)?.has(member.id) ?? false;
  }

  /** Validates the size; returns false when the payload is too large. */
  fits(payload: unknown, max = this.limits.maxPayloadBytes): boolean {
    return Buffer.byteLength(JSON.stringify(payload ?? null)) <= max;
  }

  broadcast(topic: string, event: string, payload: unknown, from: RoomMember | null): void {
    this.fanout(topic, event, payload, from);
    if (!this.notify) return;
    const msg = JSON.stringify({ i: this.instanceId, t: topic, e: event, p: payload });
    if (Buffer.byteLength(msg) > NOTIFY_MAX) {
      this.logger.debug({ topic }, "broadcast too large for other instances; delivered locally only");
      return;
    }
    this.notify(msg).catch((err) => this.logger.warn({ err }, "broadcast notify failed"));
  }

  /** Broadcast received from another instance via NOTIFY. */
  receiveRemote(raw: string): void {
    try {
      const m = JSON.parse(raw) as { i: string; t: string; e: string; p: unknown };
      if (m.i === this.instanceId || typeof m.t !== "string" || typeof m.e !== "string") return;
      this.fanout(m.t, m.e, m.p, null);
    } catch {
      /* malformed notification – ignore */
    }
  }

  private fanout(topic: string, event: string, payload: unknown, from: RoomMember | null): void {
    const room = this.rooms.get(topic);
    if (!room) return;
    for (const { member, self } of room.values()) {
      if (from && member.id === from.id && !self) continue;
      member.onBroadcast(topic, event, payload);
    }
  }

  /** Current presence of a room, grouped by presence key. */
  state(topic: string): PresenceMap {
    const out: PresenceMap = {};
    for (const { key, meta } of this.presence.get(topic)?.values() ?? []) {
      const entry = out[key] ?? { metas: [] };
      entry.metas.push(meta);
      out[key] = entry;
    }
    return out;
  }

  track(topic: string, member: RoomMember, key: string, state: Record<string, unknown>): void {
    let room = this.presence.get(topic);
    if (!room) {
      room = new Map();
      this.presence.set(topic, room);
    }
    const old = room.get(member.id);
    const meta: PresenceMeta = { ...state, phx_ref: randomBytes(9).toString("base64url") };
    room.set(member.id, { key, meta });
    const leaves: PresenceMap = old ? { [old.key]: { metas: [old.meta] } } : {};
    this.diff(topic, { [key]: { metas: [meta] } }, leaves);
  }

  untrack(topic: string, member: RoomMember): void {
    const room = this.presence.get(topic);
    const old = room?.get(member.id);
    if (!room || !old) return;
    room.delete(member.id);
    if (room.size === 0) this.presence.delete(topic);
    this.diff(topic, {}, { [old.key]: { metas: [old.meta] } });
  }

  private diff(topic: string, joins: PresenceMap, leaves: PresenceMap): void {
    for (const { member } of this.rooms.get(topic)?.values() ?? [])
      member.onPresenceDiff(topic, joins, leaves);
  }
}
