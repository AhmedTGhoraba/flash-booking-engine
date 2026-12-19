# Flash Booking Engine

A ticket-booking backend built for the worst five minutes of its life: a flash sale where thousands of people hit "buy" on the same hundred seats at the same instant.

**NestJS · PostgreSQL · Redis · RabbitMQ · Docker · k6 · Testcontainers**

> **The goal:** no seat sold twice, no order lost, and no double charge, even with heavy contention, client retries, a crashed worker or a Redis outage. The [results](#results) below come from actually doing those things to it.

---

## Architecture

```mermaid
flowchart LR
    C[Clients] -->|HTTP| API[API<br/>NestJS]
    API -->|seat locks<br/>availability cache| R[(Redis)]
    API -->|ACID txn:<br/>state + outbox row| PG[(PostgreSQL)]
    W[Worker<br/>NestJS] -->|SKIP LOCKED poll| PG
    W -->|publish w/ confirms| MQ[[RabbitMQ]]
    MQ -->|order.created| W
    W -->|charge| PAY[Payment gateway<br/>simulated]
    W -->|release locks<br/>invalidate cache| R
```

Two deployables built from one codebase:

| Process | Responsibilities | Talks to |
|---|---|---|
| **api** | Holds, checkout, reads. Stateless and horizontally scalable. | Postgres, Redis |
| **worker** | Outbox relay, payment consumer, hold-expiry sweeper, housekeeping. Scale with `--scale worker=N`. | Postgres, Redis, RabbitMQ |

The API never talks to RabbitMQ. Every event leaves through the **transactional outbox**, which removes the dual-write problem entirely.

## Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant U as Buyer
    participant A as API
    participant R as Redis
    participant P as Postgres
    participant W as Worker
    participant Q as RabbitMQ

    U->>A: POST /events/:id/holds (Idempotency-Key)
    A->>P: claim Idempotency-Key
    A->>R: Lua: lock all seats or none (fast reject)
    A->>P: BEGIN, UPDATE seats ... WHERE status='AVAILABLE' (row locks, id order), COMMIT
    A-->>U: 201 hold (expires in N s)

    U->>A: POST /holds/:id/checkout (Idempotency-Key)
    A->>P: BEGIN, lock hold, INSERT order + order_seats + outbox row, COMMIT
    A-->>U: 202 PENDING_PAYMENT

    W->>P: SELECT outbox ... FOR UPDATE SKIP LOCKED
    W->>Q: publish order.created (await broker confirm)
    W->>P: mark published
    Q->>W: deliver order.created
    W->>W: charge gateway (idempotency key = order id)
    W->>P: BEGIN, inbox dedupe, order CONFIRMED, seats SOLD, COMMIT
    U->>A: GET /orders/:id → CONFIRMED
```

## How correctness is enforced

Postgres is the source of truth. Redis only makes things faster and is allowed to fail.

| Concern | Mechanism | Where |
|---|---|---|
| **Double-booking a seat** | Conditional `UPDATE … WHERE status='AVAILABLE'` inside a transaction. The row lock makes the second writer re-check and match 0 rows. A `CHECK ((status='AVAILABLE') = (hold_id IS NULL))` constraint makes inconsistent rows impossible to write. | [`holds.service.ts`](src/booking/holds.service.ts), [`001_init.sql`](migrations/001_init.sql) |
| **Partial multi-seat holds** | All-or-nothing: if fewer rows match than requested, the transaction rolls back. The Redis Lua script is all-or-nothing too. | same |
| **Deadlocks** | Seats are always locked in `ORDER BY id`, so two transactions can never wait on each other in a cycle. Deadlock/serialization errors are retried anyway. | [`database.service.ts`](src/infra/database.service.ts) |
| **Thundering herd on hot seats** | A Redis multi-key lock rejects most losers before they open a transaction or queue on a seat row lock. (They still cost two small idempotency-key writes.) If Redis is down the API **falls back to Postgres-only**: slower, still correct. | [`seat-lock.service.ts`](src/booking/seat-lock.service.ts) |
| **Client retries / double clicks** | Stripe-style `Idempotency-Key`: the first response is stored and replayed. Same key with a different body returns 422. A concurrent duplicate returns 409. | [`idempotency.interceptor.ts`](src/common/idempotency.interceptor.ts) |
| **Checking out a hold twice** | `orders.hold_id UNIQUE` plus `SELECT … FOR UPDATE` on the hold. | [`orders.service.ts`](src/booking/orders.service.ts) |
| **Lost events (dual write)** | Order and `outbox` row are committed in the same transaction. The relay only marks rows published after the broker **confirms** them. | [`outbox-relay.service.ts`](src/workers/outbox-relay.service.ts) |
| **Duplicate delivery** (at-least-once) | Inbox table (`processed_messages`), a status check on a locked order row, and a gateway idempotency key. Avoiding a double charge relies on the gateway honouring that key, as the major ones do. | [`payment.consumer.ts`](src/workers/payment.consumer.ts) |
| **Transient payment failures** | Re-published to a TTL'd delay queue that dead-letters back to the main queue. After N attempts the message goes to a DLQ. The original is acked only after the hand-off is confirmed. | same |
| **Abandoned carts** | Sweeper expires holds with `FOR UPDATE SKIP LOCKED`, so it never blocks or fights checkouts or other replicas. A partial index keeps the scan tiny. | [`hold-expiry.service.ts`](src/workers/hold-expiry.service.ts) |
| **Clock skew** | Expiry is always compared against Postgres `now()`, never the app server's clock. | — |
| **Cache stampede** | 2 s TTL plus invalidation on write, plus in-process single-flight on misses. | [`availability.cache.ts`](src/booking/availability.cache.ts) |

### Indexing choices

- `seats (event_id, status, id)` serves both the availability `GROUP BY status` and keyset pagination (`WHERE event_id=? AND status=? AND id>? ORDER BY id`) from one index.
- `holds (expires_at) WHERE status='ACTIVE'` is a **partial** index. The sweeper only ever looks at live holds, so the index stays small however many historical holds pile up.
- `outbox (id) WHERE published_at IS NULL` is also partial, so the relay's poll query stays O(backlog) instead of O(history).
- `order_seats (seat_id)` backs the double-sale audit query.

## Running it

**Prerequisites:** Docker Desktop. That's all you need for the stack and load test. Node 22+ is only needed to run tests locally.

```bash
docker compose up -d --build        # postgres, redis, rabbitmq, migrations, api, worker
curl localhost:3000/health          # {"status":"ok","postgres":"up","redis":"up"}
```

RabbitMQ management UI: <http://localhost:15672> (booking / booking).

### Try it by hand

```bash
# 1. Create an event with a 10×10 seat map
EVENT=$(curl -s localhost:3000/events -H 'Content-Type: application/json' \
  -d '{"name":"Launch night","startsAt":"2027-01-01T20:00:00Z","layout":{"rows":10,"seatsPerRow":10,"priceCents":4900}}' | jq -r .id)

# 2. Grab two seats
SEATS=$(curl -s "localhost:3000/events/$EVENT/seats?limit=2" | jq -c '[.seats[].id]')

# 3. Hold them
HOLD=$(curl -s localhost:3000/events/$EVENT/holds -H 'Content-Type: application/json' \
  -H 'X-User-Id: alice' -H "Idempotency-Key: $(uuidgen)" -d "{\"seatIds\":$SEATS}" | jq -r .holdId)

# 4. Check out → 202, then poll the order
ORDER=$(curl -s -X POST localhost:3000/holds/$HOLD/checkout -H 'X-User-Id: alice' -H "Idempotency-Key: $(uuidgen)" | jq -r .orderId)
curl -s localhost:3000/orders/$ORDER -H 'X-User-Id: alice' | jq .status    # "CONFIRMED" (or "FAILED": 5% simulated declines)
```

### Load test

```bash
docker compose --profile load run --rm k6 run /scripts/flash-sale.js
# tune: -e VUS=500 -e ITERATIONS=20000 -e ROWS=20 -e SEATS_PER_ROW=10
```

By default, 300 virtual users make 6,000 purchase attempts against 100 seats. The run **fails** unless every correctness invariant in `GET /events/:id/stats` is zero (no double-sold seats, no sold seat without a confirmed order, no confirmed order with an unsold seat), no order is left stuck in `PENDING_PAYMENT`, and p95 hold latency is under 500 ms.

### Results

Measured on one desktop (Ryzen 5 7600X, Docker Desktop on Windows 11) with k6, the API, the worker and all three datastores sharing the same machine. One run each, one API and one worker replica, so treat the numbers as indicative.

| | Baseline | Worker killed mid-sale | Redis stopped |
|---|---|---|---|
| Purchase attempts / seats | 6,000 / 100 | 15,000 / 1,000 | 6,000 / 100 |
| Throughput | 1,298 req/s | 1,085 req/s | 548 req/s |
| Hold latency p95 | 201 ms | 224 ms | **725 ms** (misses the 500 ms target) |
| Seats sold | 100 | 972 | 100 |
| Double-sold seats | 0 | 0 | 0 |
| Orders left pending | 0 | 0 | 0 |

- **Worker killed:** `SIGKILL` while 783 orders were awaiting payment and 676 events were still unpublished in the outbox. It was started again a few seconds later and settled every order. (The 28 unsold seats had been returned by declined payments or were never picked.)
- **Redis stopped:** Postgres alone kept every sale correct at a bit under half the throughput.

## Tests

```bash
npm ci
npm test            # unit tests
npm run test:e2e    # spins up real Postgres, Redis and RabbitMQ via Testcontainers (needs Docker)
```

Highlights from the e2e suite ([`booking.e2e-spec.ts`](test/e2e/booking.e2e-spec.ts)):

- **200 concurrent buyers, 1 seat → exactly one 201 and 199 409s.**
- The same kind of race (100 buyers) **with the Redis lock bypassed** still produces exactly one winner, so Postgres alone is enough.
- Overlapping multi-seat holds are all-or-nothing.
- Idempotent replay, payload mismatch (422), and missing key (400).
- Full async flow: outbox → RabbitMQ → payment worker → `CONFIRMED`, with invariants checked.
- A declined payment releases the seats **and** their Redis locks, so the next buyer can purchase immediately.
- Transient gateway failures are retried through the delay queue until they succeed.
- Hold expiry frees seats and turns a late checkout into a 410.

## API

Hold and order endpoints need an `X-User-Id` header (a stand-in for an authenticated user; see below). Creating a hold and checking out also need an `Idempotency-Key`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/events` | Create event + seat map `{name, startsAt, layout:{rows, seatsPerRow, priceCents}}` |
| `GET` | `/events/:id` | Event + availability |
| `GET` | `/events/:id/availability` | Cached counts |
| `GET` | `/events/:id/seats?status=&limit=&after=` | Keyset-paginated seat list |
| `GET` | `/events/:id/stats` | Counters + correctness invariants |
| `POST` | `/events/:id/holds` | `{seatIds}` → 201, or 409 `SEATS_UNAVAILABLE` |
| `GET` | `/holds/:id` | |
| `DELETE` | `/holds/:id` | Release early |
| `POST` | `/holds/:id/checkout` | → 202 `PENDING_PAYMENT`, 409 `HOLD_ALREADY_CHECKED_OUT`, 410 `HOLD_EXPIRED` |
| `GET` | `/orders/:id` | `PENDING_PAYMENT` → `CONFIRMED` or `FAILED` |
| `GET` | `/health` | Postgres required, Redis reported as degraded-not-down |

## Design decisions & trade-offs

- **Raw SQL over an ORM.** The interesting parts of this system *are* the queries (`FOR UPDATE`, `SKIP LOCKED`, CTE-based conditional updates, partial indexes). An ORM would hide exactly what this project is meant to show.
- **Pessimistic row locks over optimistic versioning for holds.** Under extreme contention, optimistic locking turns into a retry storm. Redis absorbs most contention before it reaches Postgres, and the remaining writers queue briefly on a row lock and then fail cleanly. A `version` column is still maintained for auditing and future optimistic paths.
- **Polling outbox over CDC (Debezium).** It's simple, has no extra infrastructure, and the latency is fine for payments (~50–200 ms). CDC would be the next step at higher volume.
- **Crash-only RabbitMQ reconnection.** If the broker connection drops, the worker exits and Docker restarts it. All state is durable (outbox, quorum queues), so a restart is always safe and much simpler than re-wiring consumers in-process.
- **Fixed-delay retry queue.** RabbitMQ per-message TTLs only expire at the head of a queue, so true exponential backoff needs one queue per delay tier. That's a straightforward extension.
- **Simulated payment gateway.** It's deterministic per idempotency key, like real gateways, with configurable decline and timeout rates. Anyone can clone and run the project with zero accounts.
- **NestJS 11 (CommonJS).** NestJS 12 is ESM-only and did not load under this Jest/ts-jest setup.

## Known limitations

- **Dead-lettered payments need a human.** After the last retry the message sits in `payments.dlq`, the order stays `PENDING_PAYMENT` and its seats stay held. There is no automatic replay or refund job.
- **A crash mid-request strands its idempotency key.** If the API dies between claiming a key and storing the response, retries with that key get a 409 until housekeeping deletes it after 24 hours.
- **`POST /events` is unauthenticated.** It is an admin endpoint with no admin check.

## Not in scope (yet)

- **Auth:** `X-User-Id` stands in for a verified JWT subject. In production this belongs at the gateway.
- **Rate limiting** per user/IP (token bucket in Redis) to stop bots from hoarding holds.
- **Observability:** Prometheus metrics (hold win/loss rate, outbox lag, DLQ depth) and OpenTelemetry tracing across the API, outbox, and worker.
- **Push notifications** for order status (SSE/WebSocket) instead of polling.
- **Waiting room / virtual queue** for truly massive drops.

## Project layout

```
src/
  main.ts / worker.ts          two entrypoints, one codebase
  booking/                     holds, checkout, events, seat locks, cache
  workers/                     outbox relay, payment consumer, expiry sweeper
  infra/                       postgres, redis, rabbitmq, migrations
  common/                      idempotency interceptor, errors
migrations/                    plain SQL, applied under an advisory lock
test/unit, test/e2e            Jest + Testcontainers
load/flash-sale.js             k6 scenario
```

## License

MIT
