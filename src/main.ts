import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureHttpApp } from './bootstrap';
import { AppConfig } from './config';

async function bootstrap(): Promise<void> {
  const app = configureHttpApp(await NestFactory.create(AppModule));
  const { port } = app.get(AppConfig);
  await app.listen(port, '0.0.0.0');
  Logger.log(`API listening on :${port}`, 'Bootstrap');
}

void bootstrap();
