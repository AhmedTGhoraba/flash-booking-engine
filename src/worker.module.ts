import { Module } from '@nestjs/common';
import { AppConfig } from './config';
import { InfraModule } from './infra/infra.module';
import { RabbitMQService } from './infra/rabbitmq.service';
import { HoldExpiryService } from './workers/hold-expiry.service';
import { HousekeepingService } from './workers/housekeeping.service';
import { OutboxRelayService } from './workers/outbox-relay.service';
import { FakePaymentGateway } from './workers/payment-gateway';
import { PaymentConsumer } from './workers/payment.consumer';
import { VoidConsumer } from './workers/void.consumer';

/**
 * Background process: outbox relay, payment consumer, hold expiry and
 * housekeeping. Stateless and horizontally scalable: run as many replicas as
 * you like (SKIP LOCKED + competing consumers keep them from stepping on each other).
 */
@Module({
  imports: [InfraModule],
  providers: [
    RabbitMQService,
    {
      provide: FakePaymentGateway,
      useFactory: (config: AppConfig) => new FakePaymentGateway(config),
      inject: [AppConfig],
    },
    OutboxRelayService,
    PaymentConsumer,
    VoidConsumer,
    HoldExpiryService,
    HousekeepingService,
  ],
})
export class WorkerModule {}
