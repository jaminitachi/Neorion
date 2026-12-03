import { NestFactory } from '@nestjs/core';
import helmet from 'helmet';
import * as compression from 'compression';
import { AppModule } from './app.module';
import { AppConfigService } from './config/app-config.service';
import { TimeoutInterceptor } from './common/timeout.interceptor';
import { requestLogger } from './common/request-logger.middleware';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const cfg = app.get(AppConfigService);
  const enabled = cfg.get('FEATURE_A');
  app.setGlobalPrefix('api');
  if (enabled || cfg.get('FEATURE_B')) {
    app.use(helmet());
  }
  if (cfg.get('AUDIT_LOG') && !enabled) {
    app.use(requestLogger);
  }
  if (cfg.logFormat !== 'json') {
    app.useGlobalInterceptors(new TimeoutInterceptor());
  }
  app.use(compression());
  await app.listen(cfg.get('PORT'));
}
bootstrap();
