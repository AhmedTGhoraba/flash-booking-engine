import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AvailabilityCache } from '../booking/availability.cache';
import { releaseHeldSeats } from '../booking/seat-release';
import { SeatLockService } from '../booking/seat-lock.service';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { PollingLoop } from './polling-loop';

const BATCH = 500;

/**
 * Returns seats from abandoned holds to the pool.
 *
 * Races with checkout are resolved by row locks: checkout takes the hold row
 * FOR UPDATE, and the sweeper uses SKIP LOCKED, so a hold mid-checkout is
 * simply skipped this round, and is CONVERTED (not ACTIVE) by the next.
 */
@Injectable()
export class HoldExpiryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HoldExpiryService.name);
  private readonly loop: PollingLoop;

  constructor(
    private readonly db: DatabaseService,
    private readonly locks: SeatLockService,
    private readonly cache: AvailabilityCache,
    config: AppConfig,
  ) {
    this.loop = new PollingLoop('HoldExpiry', config.expirySweepMs, () => this.sweep());
  }

  onApplicationBootstrap(): void {
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  async sweep(): Promise<boolean> {
    const { holdCount, released } = await this.db.transaction(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `WITH expired AS (
           SELECT id FROM holds
            WHERE status = 'ACTIVE' AND expires_at <= now()
            ORDER BY expires_at
            LIMIT $1
              FOR UPDATE SKIP LOCKED
         )
         UPDATE holds h SET status = 'EXPIRED', updated_at = now()
           FROM expired WHERE h.id = expired.id
         RETURNING h.id`,
        [BATCH],
      );
      if (rows.length === 0) return { holdCount: 0, released: [] };
      return { holdCount: rows.length, released: await releaseHeldSeats(c, rows.map((r) => r.id)) };
    });

    if (holdCount > 0) {
      await this.locks.releaseMany(released);
      await this.cache.invalidate(...released.map((s) => s.eventId));
      this.logger.log(`Expired ${holdCount} holds, released ${released.length} seats`);
    }
    return holdCount === BATCH;
  }
}
