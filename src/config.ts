import { Injectable } from '@nestjs/common';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  return value;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

/**
 * All runtime configuration, read from the environment once when the
 * container is created. Injected everywhere instead of touching process.env,
 * which keeps tests able to override values before the app boots.
 */
@Injectable()
export class AppConfig {
  readonly port = num('PORT', 3000);

  readonly databaseUrl = str('DATABASE_URL', 'postgres://booking:booking@localhost:5432/booking');
  readonly dbPoolSize = num('DB_POOL_SIZE', 20);
  readonly redisUrl = str('REDIS_URL', 'redis://localhost:6379');
  readonly rabbitUrl = str('RABBITMQ_URL', 'amqp://booking:booking@localhost:5672');

  /** How long a user may sit on held seats before they are returned to the pool. */
  readonly holdTtlSeconds = num('HOLD_TTL_SECONDS', 300);
  readonly maxSeatsPerHold = num('MAX_SEATS_PER_HOLD', 6);
  readonly availabilityCacheTtlMs = num('AVAILABILITY_CACHE_TTL_MS', 2000);

  readonly outboxPollMs = num('OUTBOX_POLL_MS', 200);
  readonly outboxBatchSize = num('OUTBOX_BATCH_SIZE', 100);
  readonly expirySweepMs = num('EXPIRY_SWEEP_MS', 1000);
  readonly housekeepingMs = num('HOUSEKEEPING_MS', 60_000);

  readonly paymentPrefetch = num('PAYMENT_PREFETCH', 16);
  readonly paymentMaxAttempts = num('PAYMENT_MAX_ATTEMPTS', 5);
  readonly paymentRetryDelayMs = num('PAYMENT_RETRY_DELAY_MS', 2000);

  /** After this long without an answer, a retry may take over a request's Idempotency-Key. */
  readonly idempotencyLockSeconds = num('IDEMPOTENCY_LOCK_SECONDS', 30);

  /** Signs access tokens. Required by the API; the worker doesn't use it. */
  readonly jwtSecret = str('JWT_SECRET', '');
  readonly jwtTtlSeconds = num('JWT_TTL_SECONDS', 3600);
  /** First admin account, created on API start if it doesn't exist. */
  readonly adminEmail = str('ADMIN_EMAIL', '');
  readonly adminPassword = str('ADMIN_PASSWORD', '');

  /** Simulated payment gateway behaviour. */
  readonly paymentDeclineRate = num('PAYMENT_DECLINE_RATE', 0.05);
  readonly paymentTransientFailureRate = num('PAYMENT_TRANSIENT_FAILURE_RATE', 0.1);
  readonly paymentLatencyMs = num('PAYMENT_LATENCY_MS', 80);
}
