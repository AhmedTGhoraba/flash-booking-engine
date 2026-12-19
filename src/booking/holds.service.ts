import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { conflict, notFound } from '../common/errors';
import type { IdempotencyClaim } from '../common/idempotency-claim';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { AvailabilityCache } from './availability.cache';
import { releaseHeldSeats } from './seat-release';
import { SeatLockService } from './seat-lock.service';

interface SeatRow {
  id: string;
  label: string;
  priceCents: number;
}

/** Redis lock outlives the DB hold slightly so the sweeper, not Redis, decides when seats free up. */
const LOCK_GRACE_MS = 5_000;

@Injectable()
export class HoldsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly locks: SeatLockService,
    private readonly cache: AvailabilityCache,
    private readonly config: AppConfig,
  ) {}

  /**
   * Places a time-limited hold on a set of seats, all-or-nothing.
   *
   * Two layers:
   *  1. Redis multi-key lock (fast path). Sheds most losing requests before
   *     they open a transaction. Skipped if Redis is unavailable.
   *  2. Postgres conditional UPDATE (source of truth). Rows are locked in id
   *     order (deadlock-free), and only rows still AVAILABLE are claimed. If we
   *     claim fewer rows than requested, the whole transaction rolls back.
   */
  async create(eventId: string, userId: string, requestedSeatIds: string[], claim: IdempotencyClaim) {
    const seatIds = [...new Set(requestedSeatIds)].sort();
    if (seatIds.length > this.config.maxSeatsPerHold) {
      throw new BadRequestException(`At most ${this.config.maxSeatsPerHold} seats per hold`);
    }

    // Stable across retries, so a retry after a crash recognises its own Redis lock.
    const holdId = claim.operationId;
    const ttlMs = this.config.holdTtlSeconds * 1000;

    const lock = await this.locks.acquire(eventId, seatIds, holdId, ttlMs + LOCK_GRACE_MS);
    if (lock === 'contended') {
      throw conflict('SEATS_UNAVAILABLE', 'One or more seats are already held or sold');
    }

    let response;
    try {
      response = await this.db.transaction(async (c) => {
        const event = await c.query('SELECT 1 FROM events WHERE id = $1', [eventId]);
        if (event.rowCount === 0) throw notFound('EVENT_NOT_FOUND', 'Event not found');

        const hold = await c.query<{ expiresAt: Date }>(
          `INSERT INTO holds (id, event_id, user_id, expires_at)
           VALUES ($1, $2, $3, now() + make_interval(secs => $4))
           RETURNING expires_at AS "expiresAt"`,
          [holdId, eventId, userId, this.config.holdTtlSeconds],
        );

        const seats = await c.query<SeatRow>(
          `WITH target AS (
             SELECT id FROM seats
              WHERE event_id = $1 AND id = ANY($2::uuid[]) AND status = 'AVAILABLE'
              ORDER BY id
                FOR UPDATE
           )
           UPDATE seats s
              SET status = 'HELD', hold_id = $3, version = s.version + 1
             FROM target
            WHERE s.id = target.id
        RETURNING s.id, s.label, s.price_cents AS "priceCents"`,
          [eventId, seatIds, holdId],
        );

        if (seats.rowCount !== seatIds.length) {
          throw conflict('SEATS_UNAVAILABLE', 'One or more seats are already held or sold');
        }
        const sorted = seats.rows.sort((a, b) => a.label.localeCompare(b.label));
        const body = {
          holdId,
          eventId,
          status: 'ACTIVE',
          expiresAt: hold.rows[0].expiresAt,
          seats: sorted,
          totalCents: sorted.reduce((sum, s) => sum + s.priceCents, 0),
        };
        await claim.complete(c, body);
        return body;
      });
    } catch (err) {
      if (lock === 'acquired') await this.locks.release(eventId, seatIds, holdId);
      throw err;
    }

    await this.cache.invalidate(eventId);
    return response;
  }

  async get(holdId: string, userId: string) {
    const { rows } = await this.db.query<{ id: string; eventId: string; userId: string; status: string; expiresAt: Date }>(
      `SELECT id, event_id AS "eventId", user_id AS "userId", status, expires_at AS "expiresAt"
         FROM holds WHERE id = $1`,
      [holdId],
    );
    const hold = rows[0];
    if (!hold) throw notFound('HOLD_NOT_FOUND', 'Hold not found');
    if (hold.userId !== userId) throw new ForbiddenException('Hold belongs to another user');
    const seats = await this.db.query<SeatRow>(
      `SELECT id, label, price_cents AS "priceCents" FROM seats WHERE hold_id = $1 ORDER BY label`,
      [holdId],
    );
    return { holdId: hold.id, eventId: hold.eventId, status: hold.status, expiresAt: hold.expiresAt, seats: seats.rows };
  }

  /** User gives seats back before the hold expires. */
  async release(holdId: string, userId: string) {
    const { eventId, released } = await this.db.transaction(async (c) => {
      const { rows } = await c.query<{ eventId: string; userId: string; status: string }>(
        `SELECT event_id AS "eventId", user_id AS "userId", status FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      const hold = rows[0];
      if (!hold) throw notFound('HOLD_NOT_FOUND', 'Hold not found');
      if (hold.userId !== userId) throw new ForbiddenException('Hold belongs to another user');
      if (hold.status !== 'ACTIVE') throw conflict('HOLD_NOT_ACTIVE', `Hold is ${hold.status}`);

      await c.query(`UPDATE holds SET status = 'RELEASED', updated_at = now() WHERE id = $1`, [holdId]);
      return { eventId: hold.eventId, released: await releaseHeldSeats(c, [holdId]) };
    });

    await this.locks.releaseMany(released);
    await this.cache.invalidate(eventId);
    return { holdId, status: 'RELEASED', releasedSeats: released.length };
  }
}
