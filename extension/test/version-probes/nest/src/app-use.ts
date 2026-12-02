import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

function UseA(req: unknown, res: unknown, next: () => void) { mark('UseA'); next(); }
function UseB(req: unknown, res: unknown, next: () => void) { mark('UseB'); next(); }
function UseC(req: unknown, res: unknown, next: () => void) { mark('UseC'); next(); }
function origin(value: string, done: (error: Error | null, allow: boolean) => void) { mark('cors'); done(null, true); }

@Controller()
class Ctl {
  @Get('m/x')
  mx() { mark('Ctl.mx'); }

  @Get('x')
  x() { mark('Ctl.x'); }
}

@Module({ controllers: [Ctl] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.use(UseA);
  app.use('/m', UseB);
  app.enableCors({ origin });
  app.use(UseC);
  const server = await app.listen(0);
  await probe(server, 'app-use');
}
bootstrap();
