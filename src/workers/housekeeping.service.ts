import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { PollingLoop } from './polling-loop';

/** Retention for bookkeeping tables that would otherwise grow forever. */
@Injectable()
export class HousekeepingService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HousekeepingService.name);
  private readonly loop: PollingLoop;

  constructor(
    private readonly db: DatabaseService,
    config: AppConfig,
  ) {
    this.loop = new PollingLoop('Housekeeping', config.housekeepingMs, () => this.run());
  }

  onApplicationBootstrap(): void {
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  async run(): Promise<boolean> {
    const keys = await this.db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
    const inbox = await this.db.query(`DELETE FROM processed_messages WHERE processed_at < now() - interval '7 days'`);
    const outbox = await this.db.query(
      `DELETE FROM outbox WHERE published_at IS NOT NULL AND published_at < now() - interval '7 days'`,
    );
    const total = (keys.rowCount ?? 0) + (inbox.rowCount ?? 0) + (outbox.rowCount ?? 0);
    if (total > 0) {
      this.logger.log(`Pruned ${keys.rowCount} idempotency keys, ${inbox.rowCount} inbox rows, ${outbox.rowCount} outbox rows`);
    }
    return false;
  }
}
