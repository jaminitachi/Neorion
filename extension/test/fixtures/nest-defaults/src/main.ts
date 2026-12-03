import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import * as compression from 'compression';
import { AppModule } from './app.module';
import { AppConfigService } from './config/app-config.service';
import { TimeoutInterceptor } from './common/timeout.interceptor';
import { requestLogger } from './common/request-logger.middleware';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const config = app.get(AppConfigService);
  app.setGlobalPrefix('api');
  if (config.helmetEnabled) {
    app.use(helmet());
  }
  if (config.compressionEnabled) {
    app.use(compression());
  }
  if (config.isProduction) {
    app.useGlobalInterceptors(new TimeoutInterceptor());
  }
  if (config.isFeatureEnabled('REQUEST_LOGGING')) {
    app.use(requestLogger);
  }
  app.useGlobalPipes(new ValidationPipe({ transform: true }));
  await app.listen(3000);
}
bootstrap();
