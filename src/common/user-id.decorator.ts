import { BadRequestException, ExecutionContext, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';

/**
 * Caller identity from the `X-User-Id` header.
 *
 * This is a deliberate stand-in for real authentication (JWT verification at
 * a gateway) so the project stays focused on concurrency. Every place that
 * reads it would read a verified token subject instead.
 */
export const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<Request>();
  const id = req.header('x-user-id');
  if (!id || id.length > 128) {
    throw new BadRequestException('X-User-Id header is required (1-128 chars)');
  }
  return id;
});
