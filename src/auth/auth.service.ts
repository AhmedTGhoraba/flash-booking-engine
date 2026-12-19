import { Injectable, Logger, OnApplicationBootstrap, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { conflict } from '../common/errors';
import { AppConfig } from '../config';
import { DatabaseService } from '../infra/database.service';
import type { AuthUser, Role } from './auth.types';
import { hashPassword, verifyPassword } from './password';

interface UserRow {
  id: string;
  passwordHash: string;
  role: Role;
}

@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuthService.name);
  /** Checked when the email is unknown, so response time doesn't reveal which emails exist. */
  private readonly decoyHash = hashPassword('no-such-user');

  constructor(
    private readonly db: DatabaseService,
    private readonly jwt: JwtService,
    private readonly config: AppConfig,
  ) {}

  /** Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD. Never promotes an existing account. */
  async onApplicationBootstrap(): Promise<void> {
    const { adminEmail, adminPassword } = this.config;
    if (!adminEmail || !adminPassword) return;
    const email = adminEmail.toLowerCase();
    const existing = await this.find(email);
    if (existing) {
      if (existing.role !== 'admin') this.logger.warn('ADMIN_EMAIL belongs to a non-admin account; leaving it unchanged');
      return;
    }
    await this.db.query(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin') ON CONFLICT (email) DO NOTHING`,
      [email, await hashPassword(adminPassword)],
    );
    this.logger.log('Created admin account');
  }

  async register(email: string, password: string) {
    const { rows } = await this.db.query<{ id: string; role: Role }>(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id, role`,
      [email.toLowerCase(), await hashPassword(password)],
    );
    if (!rows[0]) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    return this.issue(rows[0]);
  }

  async login(email: string, password: string) {
    const user = await this.find(email.toLowerCase());
    const ok = await verifyPassword(password, user?.passwordHash ?? (await this.decoyHash));
    if (!user || !ok) throw new UnauthorizedException('Wrong email or password');
    return this.issue(user);
  }

  async verify(token: string): Promise<AuthUser> {
    const { sub, role } = await this.jwt.verifyAsync<{ sub: string; role: Role }>(token);
    return { id: sub, role };
  }

  private async issue(user: AuthUser) {
    return {
      accessToken: await this.jwt.signAsync({ role: user.role }, { subject: user.id }),
      tokenType: 'Bearer',
      expiresIn: this.config.jwtTtlSeconds,
    };
  }

  private async find(email: string): Promise<UserRow | undefined> {
    const { rows } = await this.db.query<UserRow>(
      `SELECT id, password_hash AS "passwordHash", role FROM users WHERE email = $1`,
      [email],
    );
    return rows[0];
  }
}
