import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// A return before a registration makes it conditional. The probe runs with
// NODE_ENV=production, so LateMw is registered here.
@Injectable()
class EarlyMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('EarlyMw'); next(); }
}

@Injectable()
class LateMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('LateMw'); next(); }
}

@Controller('r')
class R {
  @Get()
  get() { mark('R.get'); }
}

@Module({ controllers: [R] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(EarlyMw).forRoutes('*');
    if (process.env.NODE_ENV !== 'production') return;
    consumer.apply(LateMw).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  const server = await app.listen(0);
  await probe(server, 'mw-early-return');
}
bootstrap();
