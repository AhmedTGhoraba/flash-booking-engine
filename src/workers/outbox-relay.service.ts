import { Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { RabbitMQService } from '../infra/rabbitmq.service';
import { PollingLoop } from './polling-loop';

interface OutboxRow {
  id: string;
  event_type: string;
  payload: unknown;
}

/**
 * Transactional-outbox relay: moves committed domain events from Postgres to
 * RabbitMQ.
 *
 * - `FOR UPDATE SKIP LOCKED` lets any number of worker replicas relay in
 *   parallel without picking the same rows or blocking each other.
 * - Rows are only marked published after the broker confirms them, so a
 *   crash can cause a duplicate publish but never a lost one (at-least-once).
 *   Consumers de-duplicate by message id.
 */
@Injectable()
export class OutboxRelayService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly loop: PollingLoop;

  constructor(
    private readonly db: DatabaseService,
    private readonly mq: RabbitMQService,
    private readonly config: AppConfig,
  ) {
    this.loop = new PollingLoop('OutboxRelay', config.outboxPollMs, () => this.relayBatch());
  }

  onApplicationBootstrap(): void {
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /** Returns true if the batch was full (more rows are probably waiting). */
  async relayBatch(): Promise<boolean> {
    const batchSize = this.config.outboxBatchSize;
    return this.db.transaction(async (c) => {
      const { rows } = await c.query<OutboxRow>(
        `SELECT id, event_type, payload
           FROM outbox
          WHERE published_at IS NULL
          ORDER BY id
          LIMIT $1
            FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      if (rows.length === 0) return false;

      await Promise.all(
        rows.map((row) => this.mq.publish(row.event_type, row.payload, { messageId: `outbox-${row.id}`, type: row.event_type })),
      );
      await c.query(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
      return rows.length === batchSize;
    });
  }
}
