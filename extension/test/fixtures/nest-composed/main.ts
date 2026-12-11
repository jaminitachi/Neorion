import express from 'express';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Root } from './app';

export function requestId(req: unknown, res: unknown, next: () => void) { next(); }
export function audit(req: unknown, res: unknown, next: () => void) { next(); }
export function trailing(req: unknown, res: unknown, next: () => void) { next(); }

const server = express();
server.use(requestId);
server.use('/docs', audit);

async function bootstrap() {
  const app = await NestFactory.create(Root, new ExpressAdapter(server));
  await app.init();
  server.use(trailing);
  server.listen(3000);
}
bootstrap();
