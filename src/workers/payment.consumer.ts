import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';
import { AvailabilityCache } from '../booking/availability.cache';
import { releaseHeldSeats } from '../booking/seat-release';
import { ReleasedSeat, SeatLockService } from '../booking/seat-lock.service';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { QUEUES, RabbitMQService } from '../infra/rabbitmq.service';
import { ChargeResult, FakePaymentGateway } from './payment-gateway';

const CONSUMER = 'payments';

interface OrderCreated {
  orderId: string;
}

/**
 * Charges the customer for each `order.created` event and finalises the order.
 *
 * Delivery is at-least-once, so this handler is idempotent at three levels:
 *  1. The gateway charge uses the order id as its idempotency key.
 *  2. `processed_messages` (inbox table) drops exact redeliveries.
 *  3. The order row is locked and only moved out of PENDING_PAYMENT once.
 *
 * Failures: the message is re-published to a delay queue with an attempt
 * counter. After PAYMENT_MAX_ATTEMPTS the order is FAILED, its seats go back on
 * sale, and a void is requested, because a charge that timed out may still have
 * gone through. A copy of the message is kept in the dead-letter queue.
 */
@Injectable()
export class PaymentConsumer implements OnApplicationBootstrap {
  private readonly logger = new Logger(PaymentConsumer.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly mq: RabbitMQService,
    private readonly gateway: FakePaymentGateway,
    private readonly locks: SeatLockService,
    private readonly cache: AvailabilityCache,
    private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.mq.consume(QUEUES.payments, this.config.paymentPrefetch, (msg, ch) => this.handle(msg, ch));
    this.logger.log(`Consuming ${QUEUES.payments}`);
  }

  private async handle(msg: ConsumeMessage, ch: Channel): Promise<void> {
    const messageId = String(msg.properties.messageId ?? '');
    const attempt = Number(msg.properties.headers?.['x-attempts'] ?? 0) + 1;

    let orderId: string | undefined;
    try {
      orderId = (JSON.parse(msg.content.toString()) as OrderCreated).orderId;
      if (!messageId || !orderId) throw new Error('Malformed message: missing messageId or orderId');
      await this.process(messageId, orderId);
      ch.ack(msg);
    } catch (err) {
      const reason = (err as Error).message;
      let exhausted = attempt >= this.config.paymentMaxAttempts;
      if (exhausted && orderId) {
        try {
          await this.abandon(orderId);
        } catch (abandonErr) {
          // Never park an order that is still pending: keep retrying instead.
          exhausted = false;
          this.logger.error(`Could not abandon order ${orderId}: ${(abandonErr as Error).message}`);
        }
      }
      const target = exhausted ? QUEUES.paymentsDlq : QUEUES.paymentsRetry;
      await this.mq.sendToQueue(target, msg.content, {
        messageId,
        type: msg.properties.type,
        headers: { ...msg.properties.headers, 'x-attempts': attempt, 'x-last-error': reason.slice(0, 500) },
      });
      ch.ack(msg);
      if (exhausted) this.logger.error(`Message ${messageId} dead-lettered after ${attempt} attempts: ${reason}`);
      else this.logger.warn(`Message ${messageId} failed (attempt ${attempt}), scheduled retry: ${reason}`);
    }
  }

  async process(messageId: string, orderId: string): Promise<void> {
    const { rows } = await this.db.query<{ status: string; amountCents: number }>(
      `SELECT status, amount_cents AS "amountCents" FROM orders WHERE id = $1`,
      [orderId],
    );
    const order = rows[0];
    if (!order) throw new Error(`Order ${orderId} not found`);
    if (order.status !== 'PENDING_PAYMENT') return; // already finalised by an earlier delivery

    // External call happens OUTSIDE the transaction. Never hold row locks
    // across network I/O to a third party.
    const charge = await this.gateway.charge({ idempotencyKey: `order:${orderId}`, amountCents: order.amountCents });

    const released = await this.db.transaction((c) => this.finalise(c, messageId, orderId, charge));
    await this.afterCommit(orderId, released, charge.status === 'succeeded');
  }

  /** Gives up on an order whose payment never got a definite answer. */
  async abandon(orderId: string): Promise<void> {
    const released = await this.db.transaction(async (c) => {
      const { rows } = await c.query<{ status: string; holdId: string; eventId: string }>(
        `SELECT status, hold_id AS "holdId", event_id AS "eventId" FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      const order = rows[0];
      if (!order || order.status !== 'PENDING_PAYMENT') return [];
      await c.query(
        `UPDATE orders SET status = 'FAILED', failure_reason = 'payment_unavailable', updated_at = now() WHERE id = $1`,
        [orderId],
      );
      const seats = await releaseHeldSeats(c, [order.holdId]);
      await this.emit(c, orderId, 'payment.void_requested', { orderId });
      await this.emit(c, orderId, 'order.failed', { orderId, eventId: order.eventId, reason: 'payment_unavailable' });
      return seats;
    });
    await this.afterCommit(orderId, released, false);
  }

  private async afterCommit(orderId: string, released: ReleasedSeat[], sold: boolean): Promise<void> {
    if (released.length > 0) {
      await this.locks.releaseMany(released);
      await this.cache.invalidate(...released.map((s) => s.eventId));
    } else if (sold) {
      const event = await this.db.query<{ eventId: string }>(`SELECT event_id AS "eventId" FROM orders WHERE id = $1`, [orderId]);
      if (event.rows[0]) await this.cache.invalidate(event.rows[0].eventId);
    }
  }

  private async finalise(
    c: import('pg').PoolClient,
    messageId: string,
    orderId: string,
    charge: ChargeResult,
  ): Promise<ReleasedSeat[]> {
    const { rows } = await c.query<{ status: string; holdId: string; eventId: string }>(
      `SELECT status, hold_id AS "holdId", event_id AS "eventId" FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId],
    );
    const order = rows[0];
    if (!order) return [];
    if (order.status !== 'PENDING_PAYMENT') {
      // Charged after another delivery gave up on the order: hand the money back.
      if (order.status === 'FAILED' && charge.status === 'succeeded') {
        await this.emit(c, orderId, 'payment.void_requested', { orderId });
      }
      return [];
    }

    const inbox = await c.query(
      `INSERT INTO processed_messages (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [CONSUMER, messageId],
    );
    if (inbox.rowCount === 0) return [];

    if (charge.status === 'succeeded') {
      await c.query(
        `UPDATE orders SET status = 'CONFIRMED', payment_ref = $2, updated_at = now() WHERE id = $1`,
        [orderId, charge.reference],
      );
      await c.query(
        `UPDATE seats SET status = 'SOLD', version = version + 1 WHERE hold_id = $1 AND status = 'HELD'`,
        [order.holdId],
      );
      await this.emit(c, orderId, 'order.confirmed', { orderId, eventId: order.eventId, paymentRef: charge.reference });
      return [];
    }

    await c.query(
      `UPDATE orders SET status = 'FAILED', payment_ref = $2, failure_reason = $3, updated_at = now() WHERE id = $1`,
      [orderId, charge.reference, charge.reason],
    );
    const released = await releaseHeldSeats(c, [order.holdId]);
    await this.emit(c, orderId, 'order.failed', { orderId, eventId: order.eventId, reason: charge.reason });
    return released;
  }

  /** Downstream events (e-mail, analytics) go through the outbox too. */
  private async emit(c: import('pg').PoolClient, orderId: string, type: string, payload: object): Promise<void> {
    await c.query(
      `INSERT INTO outbox (aggregate_type, aggregate_id, event_type, payload) VALUES ('order', $1, $2, $3)`,
      [orderId, type, JSON.stringify(payload)],
    );
  }
}
