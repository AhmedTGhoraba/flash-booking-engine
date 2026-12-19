import { Global, Module } from '@nestjs/common';
import { AvailabilityCache } from '../booking/availability.cache';
import { SeatLockService } from '../booking/seat-lock.service';
import { AppConfig } from '../config';
import { DatabaseService } from './database.service';
import { RedisService } from './redis.service';

/** Shared by both the API and the worker process. */
@Global()
@Module({
  providers: [AppConfig, DatabaseService, RedisService, SeatLockService, AvailabilityCache],
  exports: [AppConfig, DatabaseService, RedisService, SeatLockService, AvailabilityCache],
})
export class InfraModule {}
