import { INestApplication, ValidationPipe } from '@nestjs/common';

/** Shared HTTP setup, used by main.ts and the e2e tests so both behave identically. */
export function configureHttpApp(app: INestApplication): INestApplication {
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  return app;
}
