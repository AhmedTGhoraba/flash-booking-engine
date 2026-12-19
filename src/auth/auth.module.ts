import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { AppConfig } from '../config';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';

const ISSUER = 'flash-booking-engine';

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => {
        if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be set to at least 32 characters');
        return {
          secret: config.jwtSecret,
          signOptions: { algorithm: 'HS256', issuer: ISSUER, expiresIn: config.jwtTtlSeconds },
          verifyOptions: { algorithms: ['HS256'], issuer: ISSUER },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AuthModule {}
