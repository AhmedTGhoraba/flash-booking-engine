import { Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseInterceptors } from '@nestjs/common';
import { Claim, IdempotencyClaim } from '../common/idempotency-claim';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { UserId } from '../common/user-id.decorator';
import { OrdersService } from './orders.service';

@Controller()
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  /** 202 Accepted: the order exists, payment is processed asynchronously. */
  @Post('holds/:holdId/checkout')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(IdempotencyInterceptor)
  checkout(
    @Param('holdId', ParseUUIDPipe) holdId: string,
    @UserId() userId: string,
    @Claim() claim: IdempotencyClaim,
  ) {
    return this.orders.checkout(holdId, userId, claim);
  }

  @Get('orders/:orderId')
  get(@Param('orderId', ParseUUIDPipe) orderId: string, @UserId() userId: string) {
    return this.orders.get(orderId, userId);
  }
}
