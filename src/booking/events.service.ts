import { BadRequestException, Injectable } from '@nestjs/common';
import { notFound } from '../common/errors';
import { DatabaseService } from '../infra/database.service';
import { Availability, AvailabilityCache } from './availability.cache';
import { CreateEventDto, ListSeatsQuery } from './dto';

const MAX_SEATS_PER_EVENT = 50_000;

@Injectable()
export class EventsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly cache: AvailabilityCache,
  ) {}

  async create(dto: CreateEventDto) {
    const { rows, seatsPerRow, priceCents } = dto.layout;
    if (rows * seatsPerRow > MAX_SEATS_PER_EVENT) {
      throw new BadRequestException(`An event may have at most ${MAX_SEATS_PER_EVENT} seats`);
    }
    return this.db.transaction(async (c) => {
      const event = await c.query<{ id: string; name: string; startsAt: Date }>(
        `INSERT INTO events (name, starts_at) VALUES ($1, $2) RETURNING id, name, starts_at AS "startsAt"`,
        [dto.name, dto.startsAt],
      );
      const eventId = event.rows[0].id;
      // Set-based insert: one round trip regardless of venue size.
      const seats = await c.query(
        `INSERT INTO seats (event_id, label, price_cents)
         SELECT $1, 'R' || r || '-S' || s, $2
           FROM generate_series(1, $3::int) AS r, generate_series(1, $4::int) AS s`,
        [eventId, priceCents, rows, seatsPerRow],
      );
      return { ...event.rows[0], seatCount: seats.rowCount };
    });
  }

  async get(eventId: string) {
    const { rows } = await this.db.query<{ id: string; name: string; startsAt: Date }>(
      `SELECT id, name, starts_at AS "startsAt" FROM events WHERE id = $1`,
      [eventId],
    );
    if (!rows[0]) throw notFound('EVENT_NOT_FOUND', 'Event not found');
    return { ...rows[0], availability: await this.availability(eventId) };
  }

  availability(eventId: string): Promise<Availability> {
    return this.cache.get(eventId, async () => {
      const { rows } = await this.db.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM seats WHERE event_id = $1 GROUP BY status`,
        [eventId],
      );
      const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
      const available = by.AVAILABLE ?? 0;
      const held = by.HELD ?? 0;
      const sold = by.SOLD ?? 0;
      return { total: available + held + sold, available, held, sold };
    });
  }

  /** Keyset pagination: stable and O(limit) at any depth, unlike OFFSET. */
  async listSeats(eventId: string, q: ListSeatsQuery) {
    const limit = q.limit ?? 100;
    const { rows } = await this.db.query(
      `SELECT id, label, price_cents AS "priceCents", status
         FROM seats
        WHERE event_id = $1
          AND ($2::seat_status IS NULL OR status = $2::seat_status)
          AND ($3::uuid IS NULL OR id > $3::uuid)
        ORDER BY id
        LIMIT $4`,
      [eventId, q.status ?? null, q.after ?? null, limit],
    );
    return { seats: rows, nextCursor: rows.length === limit ? rows[rows.length - 1].id : null };
  }

  /**
   * Live counters plus correctness invariants. The load test asserts all
   * invariants are zero after hammering the system.
   */
  async stats(eventId: string) {
    const seats = await this.db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM seats WHERE event_id = $1 GROUP BY status`,
      [eventId],
    );
    const orders = await this.db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM orders WHERE event_id = $1 GROUP BY status`,
      [eventId],
    );
    const inv = await this.db.query<{
      doubleSoldSeats: number;
      soldWithoutConfirmedOrder: number;
      confirmedSeatsNotSold: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM (
            SELECT os.seat_id
              FROM order_seats os JOIN orders o ON o.id = os.order_id
             WHERE o.event_id = $1 AND o.status = 'CONFIRMED'
             GROUP BY os.seat_id HAVING count(*) > 1) d) AS "doubleSoldSeats",
         (SELECT count(*)::int FROM seats s
           WHERE s.event_id = $1 AND s.status = 'SOLD'
             AND NOT EXISTS (
               SELECT 1 FROM order_seats os JOIN orders o ON o.id = os.order_id
                WHERE os.seat_id = s.id AND o.status = 'CONFIRMED')) AS "soldWithoutConfirmedOrder",
         (SELECT count(*)::int
            FROM order_seats os
            JOIN orders o ON o.id = os.order_id
            JOIN seats s  ON s.id = os.seat_id
           WHERE o.event_id = $1 AND o.status = 'CONFIRMED' AND s.status <> 'SOLD') AS "confirmedSeatsNotSold"`,
      [eventId],
    );
    const toMap = (rows: { status: string; n: number }[]) => Object.fromEntries(rows.map((r) => [r.status, r.n]));
    return { seats: toMap(seats.rows), orders: toMap(orders.rows), invariants: inv.rows[0] };
  }
}
