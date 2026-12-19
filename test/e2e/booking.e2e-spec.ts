import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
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
import { stableHash } from '../../src/common/stable-hash';
import { AppConfig } from '../../src/config';
import { DatabaseService } from '../../src/infra/database.service';
import { runMigrations } from '../../src/infra/migrate';
import { WorkerModule } from '../../src/worker.module';
import { FakePaymentGateway } from '../../src/workers/payment-gateway';
import { PaymentConsumer } from '../../src/workers/payment.consumer';

/**
 * Full-stack tests against real Postgres, Redis and RabbitMQ (via
 * Testcontainers), with the API and worker running in one process.
 */
jest.setTimeout(180_000);

const ADMIN = { email: 'Admin@example.test', password: 'e2e-admin-password' };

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
      JWT_SECRET: 'e2e-only-secret-e2e-only-secret-e2e',
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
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

  /** Signs a token directly; the auth tests below cover the real login flow. */
  const bearer = (userId: string, role = 'customer') =>
    `Bearer ${app.get(JwtService, { strict: false }).sign({ role }, { subject: userId })}`;

  const stats = (eventId: string) =>
    request(http).get(`/events/${eventId}/stats`).set('Authorization', bearer('admin', 'admin')).expect(200);

  async function createEvent(rows = 1, seatsPerRow = 10, priceCents = 5_000) {
    const event = await request(http)
      .post('/events')
      .set('Authorization', bearer('admin', 'admin'))
      .send({ name: 'Test concert', startsAt: new Date(Date.now() + 86_400_000).toISOString(), layout: { rows, seatsPerRow, priceCents } })
      .expect(201);
    const seats = await request(http).get(`/events/${event.body.id}/seats`).query({ limit: 1000 }).expect(200);
    return { eventId: event.body.id as string, seatIds: (seats.body.seats as { id: string }[]).map((s) => s.id) };
  }

  const hold = (eventId: string, seatIds: string[], user = `user-${randomUUID()}`, key = randomUUID()) =>
    request(http).post(`/events/${eventId}/holds`).set('Authorization', bearer(user)).set('Idempotency-Key', key).send({ seatIds });

  const checkout = (holdId: string, user: string, key = randomUUID()) =>
    request(http).post(`/holds/${holdId}/checkout`).set('Authorization', bearer(user)).set('Idempotency-Key', key).send();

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
    request(http).get(`/orders/${orderId}`).set('Authorization', bearer(user)).then((r) => r.body.status as string);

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
    await request(http).post(`/events/${eventId}/holds`).set('Authorization', bearer('u')).send({ seatIds: [seatIds[0]] }).expect(400);
  });

  /** Leaves the key as an API process that died mid-request would. */
  const strandKey = (user: string, key: string, eventId: string, seatIds: string[], lockedSecondsAgo: number) =>
    db.query<{ operationId: string }>(
      `INSERT INTO idempotency_keys (scope, key, request_hash, locked_at)
       VALUES ($1, $2, $3, now() - make_interval(secs => $4)) RETURNING operation_id AS "operationId"`,
      [`POST /events/:eventId/holds ${user}`, key, stableHash({ params: { eventId }, body: { seatIds } }), lockedSecondsAgo],
    );

  it('lets a retry finish a request whose API process died, even if it left a Redis lock behind', async () => {
    const { eventId, seatIds } = await createEvent();
    const key = randomUUID();
    const { rows } = await strandKey('crashed', key, eventId, [seatIds[0]], 60);
    await app.get(SeatLockService).acquire(eventId, [seatIds[0]], rows[0].operationId, 60_000);

    const retry = await hold(eventId, [seatIds[0]], 'crashed', key).expect(201);
    expect(retry.body.holdId).toBe(rows[0].operationId);
    const replay = await hold(eventId, [seatIds[0]], 'crashed', key).expect(201);
    expect(replay.body).toEqual(retry.body);
  });

  it('does not take over a key whose request may still be running', async () => {
    const { eventId, seatIds } = await createEvent();
    const key = randomUUID();
    await strandKey('in-flight', key, eventId, [seatIds[0]], 1);
    await hold(eventId, [seatIds[0]], 'in-flight', key).expect(409);
    expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
  });

  it('rolls back a slow request that a retry has already taken over', async () => {
    const { eventId, seatIds } = await createEvent();
    const key = randomUUID();
    const locks = app.get(SeatLockService);
    const spy = jest.spyOn(locks, 'acquire').mockImplementationOnce(async () => {
      await db.query('UPDATE idempotency_keys SET owner_token = gen_random_uuid() WHERE key = $1', [key]);
      return 'acquired';
    });
    try {
      await hold(eventId, [seatIds[0]], 'slow', key).expect(409);
      expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
    } finally {
      spy.mockRestore();
    }
  });

  // ------------------------------------------------------------------- auth

  it('registers, logs in, and rejects bad credentials', async () => {
    const creds = { email: 'Buyer@example.test', password: 'correct-horse-battery' };
    await request(http).post('/auth/register').send(creds).expect(201);
    const dup = await request(http).post('/auth/register').send({ ...creds, email: 'buyer@example.test' }).expect(409);
    expect(dup.body.code).toBe('EMAIL_TAKEN');

    const login = await request(http).post('/auth/login').send(creds).expect(200);
    const { eventId, seatIds } = await createEvent();
    await request(http)
      .post(`/events/${eventId}/holds`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .set('Idempotency-Key', randomUUID())
      .send({ seatIds: [seatIds[0]] })
      .expect(201);

    await request(http).post('/auth/login').send({ ...creds, password: 'wrong-password' }).expect(401);
    await request(http).post('/auth/login').send({ ...creds, email: 'nobody@example.test' }).expect(401);
  });

  it('only lets admins create events, and never lets a sign-up choose its role', async () => {
    const body = { name: 'Nope', startsAt: new Date().toISOString(), layout: { rows: 1, seatsPerRow: 1, priceCents: 1 } };
    await request(http).post('/events').send(body).expect(401);
    await request(http).post('/events').set('Authorization', bearer('someone')).send(body).expect(403);
    await request(http)
      .post('/auth/register')
      .send({ email: 'sneaky@example.test', password: 'long-enough-pass', role: 'admin' })
      .expect(400);

    const admin = await request(http).post('/auth/login').send(ADMIN).expect(200);
    await request(http).post('/events').set('Authorization', `Bearer ${admin.body.accessToken}`).send(body).expect(201);
  });

  it('rejects forged, unsigned and expired tokens', async () => {
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const claims = { sub: 'x', role: 'admin', iss: 'flash-booking-engine', exp: 9_999_999_999 };
    const good = bearer('x', 'admin').split(' ')[1];
    const tampered = [good.split('.')[0], part(claims), good.split('.')[2]].join('.');
    const unsigned = `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.`;
    const expired = app.get(JwtService, { strict: false }).sign({ role: 'admin' }, { subject: 'x', expiresIn: -1 });
    for (const token of [tampered, unsigned, expired]) {
      await request(http).get(`/events/${randomUUID()}/stats`).set('Authorization', `Bearer ${token}`).expect(401);
    }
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

    expect((await stats(eventId)).body.invariants).toEqual({ doubleSoldSeats: 0, soldWithoutConfirmedOrder: 0, confirmedSeatsNotSold: 0 });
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

  it('gives up after the last attempt: fails the order, frees the seats, voids the charge', async () => {
    const voided = jest.spyOn(app.get(FakePaymentGateway), 'void');
    const maxAttempts = config.paymentMaxAttempts;
    Object.assign(config, { paymentTransientFailureRate: 1, paymentMaxAttempts: 2 });
    try {
      const { eventId, seatIds } = await createEvent();
      const user = 'unlucky-buyer';
      const h = await hold(eventId, [seatIds[0]], user).expect(201);
      const order = await checkout(h.body.holdId, user).expect(202);

      await waitFor(async () => (await orderStatus(order.body.orderId, user)) === 'FAILED');
      expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
      await hold(eventId, [seatIds[0]]).expect(201);

      // The gateway is still down, so the void has to survive failures too.
      await waitFor(async () => voided.mock.calls.length >= 2);
      Object.assign(config, { paymentTransientFailureRate: 0 });
      const failed = voided.mock.calls.length;
      await waitFor(async () => voided.mock.calls.length > failed);
      expect(voided).toHaveBeenLastCalledWith(`order:${order.body.orderId}`);
      await expect(voided.mock.results.at(-1)!.value).resolves.toBeUndefined();
    } finally {
      Object.assign(config, { paymentTransientFailureRate: 0, paymentMaxAttempts: maxAttempts });
      voided.mockRestore();
    }
  });

  it('voids a charge that succeeds after its order was abandoned', async () => {
    const gateway = app.get(FakePaymentGateway);
    const consumer = app.get(PaymentConsumer);
    const voided = jest.spyOn(gateway, 'void');
    const charge = jest.spyOn(gateway, 'charge').mockImplementationOnce(async ({ idempotencyKey }) => {
      await consumer.abandon(idempotencyKey.replace('order:', ''));
      return { status: 'succeeded', reference: 'late' };
    });
    try {
      const { eventId, seatIds } = await createEvent();
      const h = await hold(eventId, [seatIds[0]], 'late-buyer').expect(201);
      const order = await checkout(h.body.holdId, 'late-buyer').expect(202);
      // One void from giving up, one from the late success.
      await waitFor(async () => voided.mock.calls.filter(([k]) => k === `order:${order.body.orderId}`).length === 2);
      expect(await orderStatus(order.body.orderId, 'late-buyer')).toBe('FAILED');
      expect(await seatStatus(seatIds[0])).toBe('AVAILABLE');
    } finally {
      charge.mockRestore();
      voided.mockRestore();
    }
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

    await request(http).delete(`/holds/${h.body.holdId}`).set('Authorization', bearer('intruder')).expect(403);
    await request(http).delete(`/holds/${h.body.holdId}`).set('Authorization', bearer('owner')).expect(200);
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
