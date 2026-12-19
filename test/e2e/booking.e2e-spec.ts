import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RabbitMQContainer, StartedRabbitMQContainer } from '@testcontainers/rabbitmq';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { SeatLockService } from '../../src/booking/seat-lock.service';
import { configureHttpApp } from '../../src/bootstrap';
import { AppConfig } from '../../src/config';
import { DatabaseService } from '../../src/infra/database.service';
import { runMigrations } from '../../src/infra/migrate';
import { WorkerModule } from '../../src/worker.module';

/**
 * Full-stack tests against real Postgres, Redis and RabbitMQ (via
 * Testcontainers), with the API and worker running in one process.
 */
jest.setTimeout(180_000);

describe('Booking engine (e2e)', () => {
  let pg: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let rabbit: StartedRabbitMQContainer;
  let app: INestApplication;
  let db: DatabaseService;
  let config: AppConfig;
  let http: Server;

  beforeAll(async () => {
    [pg, redis, rabbit] = await Promise.all([
      new PostgreSqlContainer('postgres:17-alpine').start(),
      new RedisContainer('redis:7-alpine').start(),
      new RabbitMQContainer('rabbitmq:4-management-alpine').start(),
    ]);
    Object.assign(process.env, {
      DATABASE_URL: pg.getConnectionUri(),
      REDIS_URL: redis.getConnectionUrl(),
      RABBITMQ_URL: rabbit.getAmqpUrl(),
      DB_POOL_SIZE: '30',
      OUTBOX_POLL_MS: '50',
      EXPIRY_SWEEP_MS: '100',
      PAYMENT_RETRY_DELAY_MS: '300',
      PAYMENT_MAX_ATTEMPTS: '10',
      PAYMENT_DECLINE_RATE: '0',
      PAYMENT_TRANSIENT_FAILURE_RATE: '0',
      PAYMENT_LATENCY_MS: '0',
    });
    await runMigrations(pg.getConnectionUri(), () => undefined);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule, WorkerModule] }).compile();
    app = configureHttpApp(moduleRef.createNestApplication({ logger: ['error'] }));
    await app.init();
    db = app.get(DatabaseService);
    config = app.get(AppConfig);
    http = app.getHttpServer();
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all([pg?.stop(), redis?.stop(), rabbit?.stop()]);
  });

  // ---------------------------------------------------------------- helpers

  async function createEvent(rows = 1, seatsPerRow = 10, priceCents = 5_000) {
    const event = await request(http)
      .post('/events')
      .send({ name: 'Test concert', startsAt: new Date(Date.now() + 86_400_000).toISOString(), layout: { rows, seatsPerRow, priceCents } })
      .expect(201);
    const seats = await request(http).get(`/events/${event.body.id}/seats`).query({ limit: 1000 }).expect(200);
    return { eventId: event.body.id as string, seatIds: (seats.body.seats as { id: string }[]).map((s) => s.id) };
  }

  const hold = (eventId: string, seatIds: string[], user = `user-${randomUUID()}`, key = randomUUID()) =>
    request(http).post(`/events/${eventId}/holds`).set('X-User-Id', user).set('Idempotency-Key', key).send({ seatIds });

  const checkout = (holdId: string, user: string, key = randomUUID()) =>
    request(http).post(`/holds/${holdId}/checkout`).set('X-User-Id', user).set('Idempotency-Key', key).send();

  async function waitFor<T>(probe: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('waitFor timed out');
  }

  const seatStatus = async (seatId: string) =>
    (await db.query<{ status: string }>('SELECT status FROM seats WHERE id = $1', [seatId])).rows[0].status;

  const orderStatus = (orderId: string, user: string) =>
    request(http).get(`/orders/${orderId}`).set('X-User-Id', user).then((r) => r.body.status as string);

  // ------------------------------------------------------------ concurrency

  it('lets exactly one of 200 concurrent buyers hold the same seat', async () => {
    const { eventId, seatIds } = await createEvent();
    const responses = await Promise.all(Array.from({ length: 200 }, () => hold(eventId, [seatIds[0]])));

    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(199);

    const holds = await db.query('SELECT 1 FROM holds WHERE event_id = $1', [eventId]);
    expect(holds.rowCount).toBe(1);
    expect(await seatStatus(seatIds[0])).toBe('HELD');
  });

  it('still lets exactly one win when the Redis fast path is unavailable (Postgres is the guarantee)', async () => {
    const locks = app.get(SeatLockService);
    const spy = jest.spyOn(locks, 'acquire').mockResolvedValue('redis-unavailable');
    try {
      const { eventId, seatIds } = await createEvent();
      const responses = await Promise.all(Array.from({ length: 100 }, () => hold(eventId, [seatIds[0], seatIds[1]])));
      expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
      expect(responses.filter((r) => r.status === 409)).toHaveLength(99);
    } finally {
      spy.mockRestore();
    }
  });

  it('treats multi-seat holds as all-or-nothing', async () => {
    const { eventId, seatIds } = await createEvent();
    await hold(eventId, [seatIds[0], seatIds[1]]).expect(201);

    const overlapping = await hold(eventId, [seatIds[1], seatIds[2]]);
    expect(overlapping.status).toBe(409);
    expect(overlapping.body.code).toBe('SEATS_UNAVAILABLE');
    expect(await seatStatus(seatIds[2])).toBe('AVAILABLE');
  });

  // ------------------------------------------------------------ idempotency

  it('replays the original response for a retried Idempotency-Key', async () => {
    const { eventId, seatIds } = await createEvent();
    const user = 'retry-user';
    const key = randomUUID();

    const first = await hold(eventId, [seatIds[0]], user, key).expect(201);
    const retry = await hold(eventId, [seatIds[0]], user, key).expect(201);

    expect(retry.body.holdId).toBe(first.body.holdId);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const holds = await db.query('SELECT 1 FROM holds WHERE event_id = $1', [eventId]);
    expect(holds.rowCount).toBe(1);
  });

  it('rejects reuse of an Idempotency-Key with a different payload', async () => {
    const { eventId, seatIds } = await createEvent();
    const key = randomUUID();
    await hold(eventId, [seatIds[0]], 'u', key).expect(201);
    await hold(eventId, [seatIds[1]], 'u', key).expect(422);
  });

  it('requires an Idempotency-Key on unsafe endpoints', async () => {
    const { eventId, seatIds } = await createEvent();
    await request(http).post(`/events/${eventId}/holds`).set('X-User-Id', 'u').send({ seatIds: [seatIds[0]] }).expect(400);
  });

  // ----------------------------------------------------- checkout & payment

  it('confirms an order asynchronously via outbox → RabbitMQ → payment worker', async () => {
    const { eventId, seatIds } = await createEvent(1, 10, 2_500);
    const user = 'buyer';
    const h = await hold(eventId, [seatIds[0], seatIds[1]], user).expect(201);
    expect(h.body.totalCents).toBe(5_000);

    const order = await checkout(h.body.holdId, user).expect(202);
    expect(order.body).toMatchObject({ status: 'PENDING_PAYMENT', amountCents: 5_000 });

    await waitFor(async () => (await orderStatus(order.body.orderId, user)) === 'CONFIRMED');
    expect(await seatStatus(seatIds[0])).toBe('SOLD');
    expect(await seatStatus(seatIds[1])).toBe('SOLD');

    const again = await checkout(h.body.holdId, user);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'HOLD_ALREADY_CHECKED_OUT', orderId: order.body.orderId });

    const stats = await request(http).get(`/events/${eventId}/stats`).expect(200);
    expect(stats.body.invariants).toEqual({ doubleSoldSeats: 0, soldWithoutConfirmedOrder: 0, confirmedSeatsNotSold: 0 });
  });

  it('releases seats back to the pool when payment is declined', async () => {
    Object.assign(config, { paymentDeclineRate: 1 });
    try {
      const { eventId, seatIds } = await createEvent();
      const user = 'declined-buyer';
      const h = await hold(eventId, [seatIds[0]], user).expect(201);
      const order = await checkout(h.body.holdId, user).expect(202);

      await waitFor(async () => (await orderStatus(order.body.orderId, user)) === 'FAILED');
      expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
      // Redis lock was released too, so someone else can buy it right away.
      await hold(eventId, [seatIds[0]]).expect(201);
    } finally {
      Object.assign(config, { paymentDeclineRate: 0 });
    }
  });

  it('retries transient payment failures through the delay queue until they succeed', async () => {
    Object.assign(config, { paymentTransientFailureRate: 1 });
    const { eventId, seatIds } = await createEvent();
    const user = 'patient-buyer';
    const h = await hold(eventId, [seatIds[0]], user).expect(201);
    const order = await checkout(h.body.holdId, user).expect(202);

    await new Promise((r) => setTimeout(r, 700)); // let it fail a couple of times
    expect(await orderStatus(order.body.orderId, user)).toBe('PENDING_PAYMENT');
    Object.assign(config, { paymentTransientFailureRate: 0 });

    await waitFor(async () => (await orderStatus(order.body.orderId, user)) === 'CONFIRMED');
  });

  // ----------------------------------------------------- expiry & release

  it('expires abandoned holds and frees their seats for other buyers', async () => {
    const { eventId, seatIds } = await createEvent();
    const user = 'slow-buyer';
    const h = await hold(eventId, [seatIds[0]], user).expect(201);

    // Fast-forward time for this hold instead of sleeping for the real TTL.
    await db.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [h.body.holdId]);

    await waitFor(async () => (await seatStatus(seatIds[0])) === 'AVAILABLE');
    const late = await checkout(h.body.holdId, user);
    expect(late.status).toBe(410);
    expect(late.body.code).toBe('HOLD_EXPIRED');

    await hold(eventId, [seatIds[0]]).expect(201);
  });

  it('lets a user release their own hold, but not someone else’s', async () => {
    const { eventId, seatIds } = await createEvent();
    const h = await hold(eventId, [seatIds[0]], 'owner').expect(201);

    await request(http).delete(`/holds/${h.body.holdId}`).set('X-User-Id', 'intruder').expect(403);
    await request(http).delete(`/holds/${h.body.holdId}`).set('X-User-Id', 'owner').expect(200);
    expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
  });

  // ------------------------------------------------------------ read paths

  it('serves availability counts', async () => {
    const { eventId, seatIds } = await createEvent(2, 5);
    await hold(eventId, [seatIds[0], seatIds[1]]).expect(201);
    const res = await request(http).get(`/events/${eventId}/availability`).expect(200);
    expect(res.body).toEqual({ total: 10, available: 8, held: 2, sold: 0 });
  });

  it('paginates seats with a keyset cursor', async () => {
    const { eventId } = await createEvent(1, 25);
    const page1 = await request(http).get(`/events/${eventId}/seats`).query({ limit: 10 }).expect(200);
    const page2 = await request(http).get(`/events/${eventId}/seats`).query({ limit: 10, after: page1.body.nextCursor }).expect(200);
    const page3 = await request(http).get(`/events/${eventId}/seats`).query({ limit: 10, after: page2.body.nextCursor }).expect(200);

    const ids = [...page1.body.seats, ...page2.body.seats, ...page3.body.seats].map((s: { id: string }) => s.id);
    expect(new Set(ids).size).toBe(25);
    expect(page3.body.nextCursor).toBeNull();
  });
});
