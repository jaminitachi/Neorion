import { RequestMethod, ValidationPipe, type Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { json } from 'express';
import { ApiRoute, HEALTH_PATH, Section } from '../common/routes';
import { registerSecurity } from './security';

export interface ServerOptions {
  renderer: Type<{ middleware(): unknown }>;
  port: number | string;
}

export async function startServer(app: NestExpressApplication, opts: ServerOptions) {
  app.use(cookieParser());
  app.use(json({ limit: '10mb' }));
  app.setGlobalPrefix(ApiRoute.Prefix, {
    exclude: [{ path: `${Section.Pages}/home`, method: RequestMethod.GET }, HEALTH_PATH],
  });
  registerSecurity(app);
  app.use(compression());
  app.use(app.get(opts.renderer).middleware());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));
  const host = process.env.HOST;
  await (host ? app.listen(opts.port, host) : app.listen(opts.port));
}
