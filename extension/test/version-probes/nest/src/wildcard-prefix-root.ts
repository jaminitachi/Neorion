import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// The starter app shape: a root controller under a global prefix with a
// global logger middleware. Whether `forRoutes('*')` covers `/api` itself
// depends on the Nest version.
@Injectable()
class StarMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StarMw'); next(); }
}

@Controller()
class RootC {
  @Get()
  root() { mark('RootC.root'); }

  @Get('x')
  x() { mark('RootC.x'); }
}

@Module({ controllers: [RootC] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(StarMw).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  const server = await app.listen(0);
  await probe(server, 'wildcard-prefix-root');
}
bootstrap();
