import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';

export function setupCsrfOriginCheck(app: NestExpressApplication, configService: ConfigService) {
  if (configService.get<string>('ENABLE_CUSTOM_DOMAINS') !== 'true') return;
  if (configService.get<string>('ENABLE_CORS') === 'true') return;
  const allowed = new Set((configService.get<string>('CUSTOM_DOMAINS') ?? '').split(','));
  app.use((req: any, res: any, next: () => void) => {
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin && !allowed.has(origin)) {
      res.status(403).end();
      return;
    }
    next();
  });
}
