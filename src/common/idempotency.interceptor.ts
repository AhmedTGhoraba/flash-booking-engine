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
import type { Request, Response } from 'express';
import { Observable, catchError, from, mergeMap, of } from 'rxjs';
import { DatabaseService } from '../infra/database.service';
import { stableHash } from './stable-hash';

interface StoredKey {
  request_hash: string;
  status_code: number | null;
  response_body: unknown;
}

/**
 * Stripe-style idempotency keys for unsafe POSTs.
 *
 * - First request with a key: claims it (INSERT ... ON CONFLICT DO NOTHING),
 *   runs the handler, stores the status + body.
 * - Retry with the same key and payload: replays the stored response verbatim
 *   (with `Idempotent-Replayed: true`) without re-running the handler.
 * - Same key, different payload: 422, since that's a client bug.
 * - Same key while the first request is still running: 409.
 *
 * Deterministic outcomes (2xx and 4xx) are stored; 5xx/unknown errors release
 * the key so the client can safely retry.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly db: DatabaseService,
    private readonly reflector: Reflector,
  ) {}

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const res = ctx.switchToHttp().getResponse<Response>();

    const key = req.header('idempotency-key');
    if (!key || key.length > 255) {
      throw new BadRequestException('Idempotency-Key header is required (1-255 chars)');
    }

    // Keys are namespaced per route and per user: two users can't collide, and
    // one user reusing a key on a different endpoint is a different operation.
    const scope = `${req.method} ${req.route?.path ?? req.path} ${req.header('x-user-id') ?? ''}`;
    const requestHash = stableHash({ params: req.params, body: req.body });

    const claimed = await this.db.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [scope, key, requestHash],
    );

    if (claimed.rowCount === 0) {
      return this.replay(scope, key, requestHash, res);
    }

    const successStatus =
      this.reflector.get<number | undefined>(HTTP_CODE_METADATA, ctx.getHandler()) ?? (req.method === 'POST' ? 201 : 200);

    return next.handle().pipe(
      mergeMap((body) => from(this.store(scope, key, successStatus, body).then(() => body))),
      catchError(async (err: unknown) => {
        if (err instanceof HttpException && err.getStatus() < 500) {
          await this.store(scope, key, err.getStatus(), err.getResponse());
        } else {
          await this.db.query(`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2`, [scope, key]);
        }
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

  private async store(scope: string, key: string, status: number, body: unknown): Promise<void> {
    await this.db.query(
      `UPDATE idempotency_keys SET status_code = $3, response_body = $4 WHERE scope = $1 AND key = $2`,
      [scope, key, status, JSON.stringify(body ?? null)],
    );
  }
}
