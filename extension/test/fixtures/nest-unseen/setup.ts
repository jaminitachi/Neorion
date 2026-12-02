import type { INestApplication } from '@nestjs/common';
import helmet from 'helmet';
import { ZodValidationPipe } from 'nestjs-zod';

export class StartupGuard {}

// Global setup applied by a helper that receives the application.
export async function setupApp(app: INestApplication) {
  app.use(helmet());
  app.useGlobalGuards(new StartupGuard());
  configurePipes(app);
}

function configurePipes(target: INestApplication) {
  target.useGlobalPipes(new ZodValidationPipe());
}
