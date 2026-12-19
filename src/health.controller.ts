import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Public } from './auth/auth.guard';
import { DatabaseService } from './infra/database.service';
import { RedisService } from './infra/redis.service';

@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Readiness: Postgres is required. Redis is reported but treated as
   * degraded-not-down, because the API keeps serving correct results without it.
   */
  @Get()
  async check() {
    const [postgres, redis] = await Promise.all([
      this.db.ping().then(() => 'up', () => 'down'),
      this.redis.ping().then(() => 'up', () => 'down'),
    ]);
    const body = { status: postgres === 'up' ? (redis === 'up' ? 'ok' : 'degraded') : 'down', postgres, redis };
    if (postgres !== 'up') throw new ServiceUnavailableException(body);
    return body;
  }
}
