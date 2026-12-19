import { ConflictException, ExecutionContext, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import type { PoolClient } from 'pg';

/**
 * Ownership of an Idempotency-Key while its request runs.
 *
 * The service calls `complete()` as the last step of its own transaction, so
 * the work and its stored response commit together. A crash leaves either both
 * or neither, which is what makes it safe for a retry to take the key over.
 */
export class IdempotencyClaim {
  constructor(
    readonly scope: string,
    readonly key: string,
    readonly ownerToken: string,
    /** Stable across takeovers. Used as the id of whatever the request creates. */
    readonly operationId: string,
    readonly successStatus: number,
  ) {}

  async complete(client: PoolClient, body: unknown): Promise<void> {
    const { rowCount } = await client.query(
      `UPDATE idempotency_keys SET status_code = $4, response_body = $5
        WHERE scope = $1 AND key = $2 AND owner_token = $3 AND status_code IS NULL`,
      [this.scope, this.key, this.ownerToken, this.successStatus, JSON.stringify(body)],
    );
    // A retry decided we were dead and took over. Roll back and let it win.
    if (rowCount === 0) throw new ConflictException('Request was superseded by a retry');
  }
}

export type ClaimedRequest = Request & { idempotency?: IdempotencyClaim };

export const Claim = createParamDecorator((_: unknown, ctx: ExecutionContext): IdempotencyClaim => {
  const claim = ctx.switchToHttp().getRequest<ClaimedRequest>().idempotency;
  if (!claim) throw new Error('@Claim() needs IdempotencyInterceptor on the route');
  return claim;
});
