import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { EventsController } from './booking/events.controller';
import { EventsService } from './booking/events.service';
import { HoldsController } from './booking/holds.controller';
import { HoldsService } from './booking/holds.service';
import { OrdersController } from './booking/orders.controller';
import { OrdersService } from './booking/orders.service';
import { HealthController } from './health.controller';
import { InfraModule } from './infra/infra.module';

/**
 * HTTP API. Depends only on Postgres and Redis. It never talks to RabbitMQ
 * directly; events leave through the outbox, relayed by the worker.
 */
@Module({
  imports: [InfraModule, AuthModule],
  controllers: [HealthController, EventsController, HoldsController, OrdersController],
  providers: [EventsService, HoldsService, OrdersService],
})
export class AppModule {}
