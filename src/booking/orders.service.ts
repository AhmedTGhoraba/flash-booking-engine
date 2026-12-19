import { ForbiddenException, Injectable } from '@nestjs/common';
import { conflict, gone, notFound } from '../common/errors';
import type { IdempotencyClaim } from '../common/idempotency-claim';
import { DatabaseService } from '../infra/database.service';

@Injectable()
export class OrdersService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Converts an active hold into a PENDING_PAYMENT order.
   *
   * The order row, its seat snapshot, the hold status change and the
   * `order.created` outbox event are written in ONE transaction. Either all of
   * it happens or none of it does. There is no window where an order exists
   * but its payment message was lost, or vice versa (the dual-write problem).
   *
   * Payment itself runs asynchronously in the worker; clients poll
   * GET /orders/:id (or would subscribe to a webhook / SSE in production).
   */
  async checkout(holdId: string, userId: string, claim: IdempotencyClaim) {
    return this.db.transaction(async (c) => {
      // FOR UPDATE serialises against the expiry sweeper and duplicate checkouts.
      const { rows } = await c.query<{ eventId: string; userId: string; status: string; expired: boolean }>(
        `SELECT event_id AS "eventId", user_id AS "userId", status, expires_at <= now() AS expired
           FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      const hold = rows[0];
      if (!hold) throw notFound('HOLD_NOT_FOUND', 'Hold not found');
      if (hold.userId !== userId) throw new ForbiddenException('Hold belongs to another user');

      if (hold.status === 'CONVERTED') {
        const existing = await c.query<{ id: string }>('SELECT id FROM orders WHERE hold_id = $1', [holdId]);
        throw conflict('HOLD_ALREADY_CHECKED_OUT', 'Hold was already checked out', { orderId: existing.rows[0]?.id });
      }
      // Expiry is evaluated with the database clock, never the app server's.
      if (hold.status !== 'ACTIVE' || hold.expired) {
        throw gone('HOLD_EXPIRED', 'Hold has expired or was released');
      }

      const seats = await c.query<{ id: string; priceCents: number }>(
        `SELECT id, price_cents AS "priceCents" FROM seats WHERE hold_id = $1 AND status = 'HELD' ORDER BY id`,
        [holdId],
      );
      if (seats.rowCount === 0) throw gone('HOLD_EXPIRED', 'Hold no longer owns any seats');

      const orderId = claim.operationId;
      const amountCents = seats.rows.reduce((sum, s) => sum + s.priceCents, 0);

      await c.query(
        `INSERT INTO orders (id, hold_id, event_id, user_id, amount_cents) VALUES ($1, $2, $3, $4, $5)`,
        [orderId, holdId, hold.eventId, userId, amountCents],
      );
      await c.query(
        `INSERT INTO order_seats (order_id, seat_id, price_cents)
         SELECT $1, unnest($2::uuid[]), unnest($3::int[])`,
        [orderId, seats.rows.map((s) => s.id), seats.rows.map((s) => s.priceCents)],
      );
      await c.query(`UPDATE holds SET status = 'CONVERTED', updated_at = now() WHERE id = $1`, [holdId]);
      await c.query(
        `INSERT INTO outbox (aggregate_type, aggregate_id, event_type, payload) VALUES ('order', $1, 'order.created', $2)`,
        [orderId, JSON.stringify({ orderId, holdId, eventId: hold.eventId, userId, amountCents })],
      );

      const response = { orderId, status: 'PENDING_PAYMENT', amountCents };
      await claim.complete(c, response);
      return response;
    });
  }

  async get(orderId: string, userId: string) {
    const { rows } = await this.db.query<{
      id: string;
      eventId: string;
      userId: string;
      status: string;
      amountCents: number;
      paymentRef: string | null;
      failureReason: string | null;
      createdAt: Date;
      updatedAt: Date;
    }>(
      `SELECT id, event_id AS "eventId", user_id AS "userId", status, amount_cents AS "amountCents",
              payment_ref AS "paymentRef", failure_reason AS "failureReason",
              created_at AS "createdAt", updated_at AS "updatedAt"
         FROM orders WHERE id = $1`,
      [orderId],
    );
    const order = rows[0];
    if (!order) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    if (order.userId !== userId) throw new ForbiddenException('Order belongs to another user');

    const seats = await this.db.query(
      `SELECT s.id, s.label, os.price_cents AS "priceCents"
         FROM order_seats os JOIN seats s ON s.id = os.seat_id
        WHERE os.order_id = $1 ORDER BY s.label`,
      [orderId],
    );
    return { ...order, seats: seats.rows };
  }
}
