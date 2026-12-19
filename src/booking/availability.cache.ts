import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config';
import { RedisService } from '../infra/redis.service';

export interface Availability {
  total: number;
  available: number;
  held: number;
  sold: number;
}

/**
 * Read-through cache for the hottest read in a flash sale: "how many seats
 * are left?". Short TTL plus explicit invalidation on every write, and an
 * in-process single-flight map so a cache miss under load triggers one
 * Postgres query per instance instead of thousands (cache stampede).
 */
@Injectable()
export class AvailabilityCache {
  private readonly logger = new Logger(AvailabilityCache.name);
  private readonly inflight = new Map<string, Promise<Availability>>();

  constructor(
    private readonly redis: RedisService,
    private readonly config: AppConfig,
  ) {}

  private key(eventId: string): string {
    return `availability:{${eventId}}`;
  }

  async get(eventId: string, load: () => Promise<Availability>): Promise<Availability> {
    try {
      const cached = await this.redis.client.get(this.key(eventId));
      if (cached) return JSON.parse(cached) as Availability;
    } catch (err) {
      this.logger.warn(`Availability cache read failed: ${(err as Error).message}`);
    }

    const pending = this.inflight.get(eventId);
    if (pending) return pending;

    const loading = (async () => {
      const fresh = await load();
      await this.redis.client
        .set(this.key(eventId), JSON.stringify(fresh), 'PX', this.config.availabilityCacheTtlMs)
        .catch((err: Error) => this.logger.warn(`Availability cache write failed: ${err.message}`));
      return fresh;
    })().finally(() => this.inflight.delete(eventId));

    this.inflight.set(eventId, loading);
    return loading;
  }

  async invalidate(...eventIds: string[]): Promise<void> {
    const unique = [...new Set(eventIds)];
    if (unique.length === 0) return;
    // One DEL per key: keys for different events may live on different cluster slots.
    await Promise.all(
      unique.map((id) =>
        this.redis.client.del(this.key(id)).catch((err: Error) => {
          this.logger.warn(`Availability cache invalidation failed: ${err.message}`);
        }),
      ),
    );
  }
}
