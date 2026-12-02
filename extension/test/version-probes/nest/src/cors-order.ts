import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

function UseA(req: unknown, res: unknown, next: () => void) { mark('UseA'); next(); }
function origin(value: string, done: (error: Error | null, allow: boolean) => void) { mark('cors'); done(null, true); }

@Injectable()
class ModMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('ModMw'); next(); }
}

@Controller('c')
class Ctl {
  @Get()
  get() { mark('Ctl.get'); }
}

@Module({ controllers: [Ctl] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ModMw).forRoutes(Ctl);
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false, cors: { origin } });
  app.use(UseA);
  const server = await app.listen(0);
  await probe(server, 'cors-order');
}
bootstrap();
