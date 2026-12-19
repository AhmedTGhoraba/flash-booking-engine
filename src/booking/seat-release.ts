import { PoolClient } from 'pg';
import { ReleasedSeat } from './seat-lock.service';

/**
 * Returns every HELD seat owned by the given holds to the pool, inside the
 * caller's transaction. Rows are locked in id order to keep lock acquisition
 * order consistent with hold creation and avoid deadlocks.
 *
 * Returns the freed seats (with their *previous* hold id) so the caller can
 * release the matching Redis locks after commit.
 */
export async function releaseHeldSeats(client: PoolClient, holdIds: string[]): Promise<ReleasedSeat[]> {
  if (holdIds.length === 0) return [];
  const { rows } = await client.query<ReleasedSeat>(
    `WITH target AS (
       SELECT id, hold_id, event_id
         FROM seats
        WHERE hold_id = ANY($1::uuid[]) AND status = 'HELD'
        ORDER BY id
          FOR UPDATE
     )
     UPDATE seats s
        SET status = 'AVAILABLE', hold_id = NULL, version = s.version + 1
       FROM target
      WHERE s.id = target.id
  RETURNING target.id AS "seatId", target.hold_id AS "holdId", target.event_id AS "eventId"`,
    [holdIds],
  );
  return rows;
}
