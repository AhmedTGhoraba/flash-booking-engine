import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  HttpException,
  Injectable,
  NestInterceptor,
  UnprocessableEntityException,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { Observable, catchError, of } from 'rxjs';
import type { AuthedRequest } from '../auth/auth.types';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import { ClaimedRequest, IdempotencyClaim } from './idempotency-claim';
import { stableHash } from './stable-hash';

interface StoredKey {
  request_hash: string;
  status_code: number | null;
  response_body: unknown;
}

/**
 * Stripe-style idempotency keys for unsafe POSTs.
 *
 * - First request with a key: claims it and runs the handler. The handler
 *   stores the success response inside its own transaction (IdempotencyClaim).
 * - Retry with the same key and payload: replays the stored response verbatim
 *   (with `Idempotent-Replayed: true`) without re-running the handler.
 * - Same key, different payload: 422, since that's a client bug.
 * - Same key while the first request is still running: 409.
 * - Same key after the first request died: once its claim is older than
 *   IDEMPOTENCY_LOCK_SECONDS, the retry takes it over and runs again.
 *
 * 4xx outcomes are stored too; 5xx/unknown errors release the key.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly db: DatabaseService,
    private readonly reflector: Reflector,
    private readonly config: AppConfig,
  ) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest & ClaimedRequest>();
    const res = ctx.switchToHttp().getResponse<Response>();

    const key = req.header('idempotency-key');
    if (!key || key.length > 255) {
      throw new BadRequestException('Idempotency-Key header is required (1-255 chars)');
    }

    // Keys are namespaced per route and per user: two users can't collide, and
    // one user reusing a key on a different endpoint is a different operation.
    const scope = `${req.method} ${req.route?.path ?? req.path} ${req.user?.id ?? ''}`;
    const requestHash = stableHash({ params: req.params, body: req.body });
    const ownerToken = randomUUID();

    const { rows } = await this.db.query<{ operationId: string }>(
      `INSERT INTO idempotency_keys AS k (scope, key, request_hash, owner_token) VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope, key) DO UPDATE SET owner_token = EXCLUDED.owner_token, locked_at = now()
         WHERE k.status_code IS NULL
           AND k.request_hash = EXCLUDED.request_hash
           AND k.locked_at < now() - make_interval(secs => $5)
       RETURNING operation_id AS "operationId"`,
      [scope, key, requestHash, ownerToken, this.config.idempotencyLockSeconds],
    );
    if (!rows[0]) return this.replay(scope, key, requestHash, res);

    const successStatus =
      this.reflector.get<number | undefined>(HTTP_CODE_METADATA, ctx.getHandler()) ?? (req.method === 'POST' ? 201 : 200);
    const claim = new IdempotencyClaim(scope, key, ownerToken, rows[0].operationId, successStatus);
    req.idempotency = claim;

    return next.handle().pipe(
      catchError(async (err: unknown) => {
        await this.settleError(claim, err);
        throw err;
      }),
    );
  }

  private async replay(scope: string, key: string, requestHash: string, res: Response): Promise<Observable<unknown>> {
    const { rows } = await this.db.query<StoredKey>(
      `SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2`,
      [scope, key],
    );
    const stored = rows[0];
    if (!stored) {
      // The original attempt failed with a 5xx and released the key between our INSERT and SELECT.
      throw new ConflictException('Concurrent request with this Idempotency-Key failed; please retry');
    }
    if (stored.request_hash !== requestHash) {
      throw new UnprocessableEntityException('Idempotency-Key was already used with a different request payload');
    }
    if (stored.status_code === null) {
      throw new ConflictException('A request with this Idempotency-Key is still being processed');
    }

    res.setHeader('Idempotent-Replayed', 'true');
    if (stored.status_code >= 400) {
      throw new HttpException(stored.response_body as Record<string, unknown>, stored.status_code);
    }
    res.status(stored.status_code);
    return of(stored.response_body);
  }

  /** Both statements only touch a key this request still owns and has not completed. */
  private async settleError(claim: IdempotencyClaim, err: unknown): Promise<void> {
    const owned = 'scope = $1 AND key = $2 AND owner_token = $3 AND status_code IS NULL';
    const params = [claim.scope, claim.key, claim.ownerToken];
    if (err instanceof HttpException && err.getStatus() < 500) {
      await this.db.query(`UPDATE idempotency_keys SET status_code = $4, response_body = $5 WHERE ${owned}`, [
        ...params,
        err.getStatus(),
        JSON.stringify(err.getResponse()),
      ]);
    } else {
      await this.db.query(`DELETE FROM idempotency_keys WHERE ${owned}`, params);
    }
  }
}
