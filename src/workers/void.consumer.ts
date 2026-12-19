import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import type { Channel, ConsumeMessage } from 'amqplib';
import { AppConfig } from '../config';
import { QUEUES, RabbitMQService } from '../infra/rabbitmq.service';
import { FakePaymentGateway } from './payment-gateway';

/**
 * Cancels the charge of an order we gave up on. Unlike a charge, this has no
 * attempt limit: the customer's money is at stake, so it retries on a fixed
 * delay until the gateway confirms. Voiding twice is harmless.
 */
@Injectable()
export class VoidConsumer implements OnApplicationBootstrap {
  private readonly logger = new Logger(VoidConsumer.name);

  constructor(
    private readonly mq: RabbitMQService,
    private readonly gateway: FakePaymentGateway,
    private readonly config: AppConfig,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.mq.consume(QUEUES.voids, this.config.paymentPrefetch, (msg, ch) => this.handle(msg, ch));
  }

  private async handle(msg: ConsumeMessage, ch: Channel): Promise<void> {
    const { orderId } = JSON.parse(msg.content.toString()) as { orderId: string };
    try {
      await this.gateway.void(`order:${orderId}`);
      this.logger.log(`Voided any charge for order ${orderId}`);
    } catch (err) {
      this.logger.warn(`Void for order ${orderId} failed, will retry: ${(err as Error).message}`);
      await this.mq.sendToQueue(QUEUES.voidsRetry, msg.content, { messageId: msg.properties.messageId });
    }
    ch.ack(msg);
  }
}
