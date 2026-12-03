import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AppConfigService } from './config/app-config.service';

const DOCS = '/docs';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const configService = app.get<ConfigService>(ConfigService);
  const appConfig = app.get(AppConfigService);
  const isPaid = configService.get<string>('ENABLE_PAID') === 'true';
  app.setGlobalPrefix('api');
  if (isPaid || appConfig.get('ENABLE_HEADERS')) {
    const mw = helmet({ contentSecurityPolicy: false });
    app.use((req, res, next) => {
      if (req.path.startsWith(DOCS)) next();
      else mw(req, res, next);
    });
  }
  await app.listen(appConfig.get('PORT'));
}
bootstrap();
