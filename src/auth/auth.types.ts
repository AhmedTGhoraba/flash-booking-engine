import type { Request } from 'express';

export type Role = 'customer' | 'admin';

export interface AuthUser {
  id: string;
  role: Role;
}

export type AuthedRequest = Request & { user?: AuthUser };
