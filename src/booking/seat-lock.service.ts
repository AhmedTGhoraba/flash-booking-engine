import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../infra/redis.service';

/**
 * All-or-nothing multi-seat lock. Runs atomically inside Redis, so two
 * overlapping requests (e.g. seats [A,B] and [B,C]) can never both win.
 * Re-acquiring a lock this hold already owns succeeds.
 */
const ACQUIRE_SCRIPT = `
for i = 1, #KEYS do
  local owner = redis.call('GET', KEYS[i])
  if owner and owner ~= ARGV[1] then return 0 end
end
for i = 1, #KEYS do
  redis.call('SET', KEYS[i], ARGV[1], 'PX', ARGV[2])
end
return 1`;

/** Only deletes keys still owned by this hold, so a late release can't free someone else's lock. */
const RELEASE_SCRIPT = `
local released = 0
for i = 1, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[1] then
    released = released + redis.call('DEL', KEYS[i])
  end
end
return released`;

export type LockOutcome = 'acquired' | 'contended' | 'redis-unavailable';

export interface ReleasedSeat {
  seatId: string;
  holdId: string;
  eventId: string;
}

/**
 * Redis seat locks: the *fast path* that rejects most losing requests before
 * they open a booking transaction or queue on a Postgres seat row lock.
 *
 * They are NOT what guarantees correctness. The conditional UPDATE in Postgres
 * is. If Redis is down or a lock silently expires, the database still refuses
 * to double-book; we simply lose the shedding optimisation.
 */
@Injectable()
export class SeatLockService {
  private readonly logger = new Logger(SeatLockService.name);

  constructor(private readonly redis: RedisService) {}

  /** `{eventId}` is a hash tag: all seats of one event live in the same Redis Cluster slot, so the multi-key script stays valid when sharded. */
  key(eventId: string, seatId: string): string {
    return `seatlock:{${eventId}}:${seatId}`;
  }

  async acquire(eventId: string, seatIds: string[], holdId: string, ttlMs: number): Promise<LockOutcome> {
    const keys = seatIds.map((id) => this.key(eventId, id));
    try {
      const result = await this.redis.client.eval(ACQUIRE_SCRIPT, keys.length, ...keys, holdId, String(ttlMs));
      return result === 1 ? 'acquired' : 'contended';
    } catch (err) {
      this.logger.warn(`Seat lock unavailable, falling back to Postgres-only locking: ${(err as Error).message}`);
      return 'redis-unavailable';
    }
  }

  async release(eventId: string, seatIds: string[], holdId: string): Promise<void> {
    if (seatIds.length === 0) return;
    const keys = seatIds.map((id) => this.key(eventId, id));
    try {
      await this.redis.client.eval(RELEASE_SCRIPT, keys.length, ...keys, holdId);
    } catch (err) {
      // Harmless: the lock TTL will clean it up, and Postgres stays authoritative.
      this.logger.warn(`Failed to release seat locks for hold ${holdId}: ${(err as Error).message}`);
    }
  }

  /** Releases locks for seats freed in bulk (expiry sweeper, failed payments). */
  async releaseMany(seats: ReleasedSeat[]): Promise<void> {
    const byHold = new Map<string, { eventId: string; seatIds: string[] }>();
    for (const s of seats) {
      const group = byHold.get(s.holdId) ?? { eventId: s.eventId, seatIds: [] };
      group.seatIds.push(s.seatId);
      byHold.set(s.holdId, group);
    }
    await Promise.all([...byHold].map(([holdId, g]) => this.release(g.eventId, g.seatIds, holdId)));
  }
}
