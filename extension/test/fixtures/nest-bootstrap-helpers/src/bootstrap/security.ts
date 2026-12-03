import type { INestApplication } from '@nestjs/common';
import { RequestIdGuard } from '../common/request-id.guard';

export const registerSecurity = (app: INestApplication) => {
  app.enableCors({ credentials: true });
  app.useGlobalGuards(new RequestIdGuard());
};
