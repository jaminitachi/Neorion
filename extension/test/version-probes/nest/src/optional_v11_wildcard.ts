import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class SplatMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('SplatMw'); next(); }
}

@Injectable()
class BraceMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('BraceMw'); next(); }
}

@Controller('w')
class W {
  @Get()
  root() { mark('W.root'); }

  @Get('x')
  x() { mark('W.x'); }
}

@Module({ controllers: [W] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(SplatMw).forRoutes('w/*splat');
    consumer.apply(BraceMw).forRoutes('w/{*splat}');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  const server = await app.listen(0);
  await probe(server, 'optional_v11_wildcard');
}
bootstrap();
