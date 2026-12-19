import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, Options, connect } from 'amqplib';
import { AppConfig } from '../config';

export const EXCHANGE = 'booking.events';

export const QUEUES = {
  payments: 'payments',
  /** Messages wait here for `PAYMENT_RETRY_DELAY_MS`, then dead-letter back into `payments`. */
  paymentsRetry: 'payments.retry',
  /** Cancels charges of abandoned orders. Retried until the gateway confirms. */
  voids: 'payments.void',
  voidsRetry: 'payments.void.retry',
  /** Messages that exhausted their retries, kept for inspection. */
  paymentsDlq: 'payments.dlq',
} as const;

export type MessageHandler = (msg: ConsumeMessage, channel: Channel) => Promise<void>;

/**
 * Thin wrapper over amqplib.
 *
 * Publishing goes through a confirm channel, so `publish()` only resolves once
 * the broker has durably accepted the message. That is what lets the outbox
 * relay safely mark rows as published.
 *
 * Reconnection strategy is deliberately "crash-only": if the broker connection
 * drops unexpectedly the process exits and the orchestrator restarts it. No
 * state lives in memory (the outbox and queues are durable), so a restart is
 * always safe and far simpler than re-wiring consumers in-process.
 */
@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMQService.name);
  private connection?: ChannelModel;
  private publishChannel?: ConfirmChannel;
  private readonly consumerChannels: Channel[] = [];
  private closing = false;

  constructor(private readonly config: AppConfig) {}

  async onModuleInit(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.connectAndDeclareTopology();
        this.logger.log('Connected to RabbitMQ');
        return;
      } catch (err) {
        if (attempt >= 30) throw err;
        this.logger.warn(`RabbitMQ not ready (${(err as Error).message}), retrying in 1s`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  private async connectAndDeclareTopology(): Promise<void> {
    const connection = await connect(this.config.rabbitUrl);
    connection.on('error', (err) => this.logger.error(`RabbitMQ connection error: ${err.message}`));
    connection.on('close', () => {
      if (this.closing) return;
      this.logger.error('RabbitMQ connection closed unexpectedly; exiting so the supervisor restarts us');
      process.exit(1);
    });

    const ch = await connection.createConfirmChannel();
    await ch.assertExchange(EXCHANGE, 'topic', { durable: true });

    // Quorum queue: replicated, durable, and the recommended default for
    // anything you cannot afford to lose.
    await ch.assertQueue(QUEUES.payments, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    await ch.bindQueue(QUEUES.payments, EXCHANGE, 'order.created');

    await ch.assertQueue(QUEUES.voids, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    await ch.bindQueue(QUEUES.voids, EXCHANGE, 'payment.void_requested');

    for (const [retry, target] of [
      [QUEUES.paymentsRetry, QUEUES.payments],
      [QUEUES.voidsRetry, QUEUES.voids],
    ]) {
      await ch.assertQueue(retry, {
        durable: true,
        arguments: {
          'x-message-ttl': this.config.paymentRetryDelayMs,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': target,
        },
      });
    }
    await ch.assertQueue(QUEUES.paymentsDlq, { durable: true });

    this.connection = connection;
    this.publishChannel = ch;
  }

  /** Publishes to the topic exchange and resolves once the broker confirms. */
  publish(routingKey: string, payload: unknown, options: Options.Publish = {}): Promise<void> {
    return this.confirmed((ch, done) =>
      ch.publish(EXCHANGE, routingKey, Buffer.from(JSON.stringify(payload)), this.withDefaults(options), done),
    );
  }

  /** Sends raw bytes straight to a queue (used for retry / DLQ routing). */
  sendToQueue(queue: string, content: Buffer, options: Options.Publish = {}): Promise<void> {
    return this.confirmed((ch, done) => ch.sendToQueue(queue, content, this.withDefaults(options), done));
  }

  async consume(queue: string, prefetch: number, handler: MessageHandler): Promise<void> {
    if (!this.connection) throw new Error('RabbitMQ is not connected');
    const ch = await this.connection.createChannel();
    await ch.prefetch(prefetch);
    this.consumerChannels.push(ch);
    await ch.consume(queue, (msg) => {
      if (!msg) return; // consumer cancelled by broker
      handler(msg, ch).catch((err) => {
        // Handlers own ack/nack; reaching here means even the error path failed.
        this.logger.error(`Unhandled consumer error on ${queue}: ${(err as Error).message}`);
        ch.nack(msg, false, true);
      });
    });
  }

  isConnected(): boolean {
    return !!this.connection && !this.closing;
  }

  private withDefaults(options: Options.Publish): Options.Publish {
    return { persistent: true, contentType: 'application/json', ...options };
  }

  private confirmed(send: (ch: ConfirmChannel, done: (err: unknown) => void) => void): Promise<void> {
    const ch = this.publishChannel;
    if (!ch) return Promise.reject(new Error('RabbitMQ is not connected'));
    return new Promise<void>((resolve, reject) => {
      send(ch, (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()));
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    for (const ch of this.consumerChannels) await ch.close().catch(() => undefined);
    await this.publishChannel?.close().catch(() => undefined);
    await this.connection?.close().catch(() => undefined);
  }
}
