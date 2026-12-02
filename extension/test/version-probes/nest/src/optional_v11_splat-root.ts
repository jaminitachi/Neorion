import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// Express 5 reads `*splat` as one or more segments and `{*splat}` as zero or
// more, so only the braced form runs on `/`.
@Injectable()
class SplatMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('SplatMw'); next(); }
}

@Injectable()
class BraceMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('BraceMw'); next(); }
}

@Controller()
class Top {
  @Get()
  root() { mark('Top.root'); }

  @Get('x')
  x() { mark('Top.x'); }
}

@Module({ controllers: [Top] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(SplatMw).forRoutes('*splat');
    consumer.apply(BraceMw).forRoutes('{*splat}');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  const server = await app.listen(0);
  await probe(server, 'optional_v11_splat-root');
}
bootstrap();
