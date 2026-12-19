import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service';
import type { AuthUser, AuthedRequest } from './auth.types';

const PUBLIC = 'auth:public';
const ADMIN = 'auth:admin';

/** Opts a route out of authentication. Everything else needs a token. */
export const Public = () => SetMetadata(PUBLIC, true);
export const AdminOnly = () => SetMetadata(ADMIN, true);

/** Registered globally, so a new route is protected unless it says otherwise. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const [scheme, token] = (req.header('authorization') ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new UnauthorizedException('Bearer token required');

    let user: AuthUser;
    try {
      user = await this.auth.verify(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    if (this.reflector.getAllAndOverride<boolean>(ADMIN, targets) && user.role !== 'admin') {
      throw new ForbiddenException('Admin role required');
    }
    req.user = user;
    return true;
  }
}
