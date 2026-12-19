import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AppConfig } from '../config';

export class TransientPaymentError extends Error {
  override readonly name = 'TransientPaymentError';
}

export interface ChargeRequest {
  /** Same key → same outcome. Real gateways (Stripe, Adyen) honour this too. */
  idempotencyKey: string;
  amountCents: number;
}

export type ChargeResult =
  | { status: 'succeeded'; reference: string }
  | { status: 'declined'; reference: string; reason: string };

/** Maps a string to a stable number in [0, 1). */
export function hashToUnit(input: string): number {
  return createHash('sha256').update(input).digest().readUInt32BE(0) / 0x1_0000_0000;
}

/**
 * Simulated card processor, so the project runs with zero external accounts.
 *
 * - Declines are deterministic per idempotency key (a retried charge for the
 *   same order gets the same answer, like a real gateway).
 * - Transient failures (timeouts, 5xx) are random, to exercise the retry queue.
 */
@Injectable()
export class FakePaymentGateway {
  constructor(private readonly config: Pick<AppConfig, 'paymentDeclineRate' | 'paymentTransientFailureRate' | 'paymentLatencyMs'>) {}

  async charge(req: ChargeRequest): Promise<ChargeResult> {
    await this.simulateNetwork();

    const reference = `pay_${createHash('sha256').update(req.idempotencyKey).digest('hex').slice(0, 20)}`;
    if (hashToUnit(req.idempotencyKey) < this.config.paymentDeclineRate) {
      return { status: 'declined', reference, reason: 'card_declined' };
    }
    return { status: 'succeeded', reference };
  }

  /**
   * Cancels or refunds whatever was charged under this key. Idempotent, and a
   * no-op if nothing was charged.
   */
  async void(_idempotencyKey: string): Promise<void> {
    await this.simulateNetwork();
  }

  private async simulateNetwork(): Promise<void> {
    const latency = this.config.paymentLatencyMs;
    if (latency > 0) await new Promise((r) => setTimeout(r, latency / 2 + Math.random() * latency));

    if (Math.random() < this.config.paymentTransientFailureRate) {
      throw new TransientPaymentError('Payment gateway timed out (simulated)');
    }
  }
}
