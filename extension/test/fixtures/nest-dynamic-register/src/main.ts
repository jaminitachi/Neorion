import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { setupCsrfOriginCheck } from './csrf-origin-check';
import { requestLogger } from './request-logger';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(await AppModule.register({ IS_GET_CONTEXT: false }));
  const configService = app.get(ConfigService);
  app.use(requestLogger);
  setupCsrfOriginCheck(app, configService);
  await app.listen(3000);
}
bootstrap();
