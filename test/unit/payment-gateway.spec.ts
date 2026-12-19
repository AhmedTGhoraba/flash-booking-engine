import { FakePaymentGateway, TransientPaymentError, hashToUnit } from '../../src/workers/payment-gateway';

const gateway = (overrides: Partial<ConstructorParameters<typeof FakePaymentGateway>[0]> = {}) =>
  new FakePaymentGateway({ paymentDeclineRate: 0, paymentTransientFailureRate: 0, paymentLatencyMs: 0, ...overrides });

describe('FakePaymentGateway', () => {
  it('always succeeds when decline and failure rates are zero', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => gateway().charge({ idempotencyKey: `order:${i}`, amountCents: 100 })),
    );
    expect(results.every((r) => r.status === 'succeeded')).toBe(true);
  });

  it('always declines when decline rate is 1', async () => {
    const result = await gateway({ paymentDeclineRate: 1 }).charge({ idempotencyKey: 'order:x', amountCents: 100 });
    expect(result).toMatchObject({ status: 'declined', reason: 'card_declined' });
  });

  it('returns the same outcome and reference for the same idempotency key', async () => {
    const gw = gateway({ paymentDeclineRate: 0.5 });
    for (let i = 0; i < 20; i++) {
      const key = `order:${i}`;
      const [a, b] = await Promise.all([gw.charge({ idempotencyKey: key, amountCents: 1 }), gw.charge({ idempotencyKey: key, amountCents: 1 })]);
      expect(a).toEqual(b);
    }
  });

  it('throws TransientPaymentError when the transient failure rate is 1', async () => {
    await expect(
      gateway({ paymentTransientFailureRate: 1 }).charge({ idempotencyKey: 'k', amountCents: 1 }),
    ).rejects.toBeInstanceOf(TransientPaymentError);
  });
});

describe('hashToUnit', () => {
  it('maps strings into [0, 1) deterministically', () => {
    for (const s of ['a', 'b', 'order:123', '']) {
      const v = hashToUnit(s);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      expect(hashToUnit(s)).toBe(v);
    }
  });

  it('is roughly uniform', () => {
    const n = 10_000;
    let below = 0;
    for (let i = 0; i < n; i++) if (hashToUnit(`k${i}`) < 0.25) below++;
    expect(below / n).toBeGreaterThan(0.22);
    expect(below / n).toBeLessThan(0.28);
  });
});
