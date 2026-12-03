import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { requestId } from './request-id.middleware';

async function bootstrap() {
  // Read configuration from a short-lived application, then build the one that serves HTTP.
  const bootApp = await NestFactory.create(AppModule);
  const port = bootApp.get(ConfigService).get<number>('PORT');
  await bootApp.close();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  app.setGlobalPrefix('api', { exclude: ['health'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
  app.use(requestId);
  await app.listen(port);
}
bootstrap();
