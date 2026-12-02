import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// A HEAD request reaches a GET handler. Method-bound middleware and method-bound
// exclusions decide differently for it depending on the Nest version.
@Injectable()
class GetMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('GetMw'); next(); }
}

@Injectable()
class ExMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('ExMw'); next(); }
}

@Injectable()
class AllMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('AllMw'); next(); }
}

@Controller('h')
class H {
  @Get('a')
  a() { mark('H.a'); }

  @Get('b')
  b() { mark('H.b'); }
}

@Module({ controllers: [H] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(GetMw).forRoutes({ path: 'h/a', method: RequestMethod.GET });
    consumer.apply(ExMw).exclude({ path: 'h/b', method: RequestMethod.GET }).forRoutes(H);
    consumer.apply(AllMw).forRoutes({ path: 'h/a', method: RequestMethod.ALL });
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  const server = await app.listen(0);
  await probe(server, 'head');
}
bootstrap();
