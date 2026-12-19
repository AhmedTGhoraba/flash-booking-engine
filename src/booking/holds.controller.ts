import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, UseInterceptors } from '@nestjs/common';
import { Claim, IdempotencyClaim } from '../common/idempotency-claim';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { UserId } from '../common/user-id.decorator';
import { CreateHoldDto } from './dto';
import { HoldsService } from './holds.service';

@Controller()
export class HoldsController {
  constructor(private readonly holds: HoldsService) {}

  @Post('events/:eventId/holds')
  @UseInterceptors(IdempotencyInterceptor)
  create(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @UserId() userId: string,
    @Claim() claim: IdempotencyClaim,
    @Body() dto: CreateHoldDto,
  ) {
    return this.holds.create(eventId, userId, dto.seatIds, claim);
  }

  @Get('holds/:holdId')
  get(@Param('holdId', ParseUUIDPipe) holdId: string, @UserId() userId: string) {
    return this.holds.get(holdId, userId);
  }

  @Delete('holds/:holdId')
  release(@Param('holdId', ParseUUIDPipe) holdId: string, @UserId() userId: string) {
    return this.holds.release(holdId, userId);
  }
}
