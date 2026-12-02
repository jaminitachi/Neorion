import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class WildMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('WildMw'); next(); }
}

@Injectable()
class StarMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StarMw'); next(); }
}

@Controller('w')
class W {
  @Get()
  root() { mark('W.root'); }

  @Get('x')
  x() { mark('W.x'); }

  @Get('x/y')
  deep() { mark('W.deep'); }
}

@Controller()
class Top {
  @Get('top')
  top() { mark('Top.top'); }
}

@Module({ controllers: [W, Top] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(WildMw).forRoutes('w/*');
    consumer.apply(StarMw).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  const server = await app.listen(0);
  await probe(server, 'wildcard');
}
bootstrap();
