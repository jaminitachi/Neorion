import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, Post, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// Excluding `/` from the global prefix adds a root mount for wildcard
// middleware. From Nest 10 a root mount replaces the others.
@Injectable()
class StrMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StrMw'); next(); }
}

@Injectable()
class GetMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('GetMw'); next(); }
}

@Controller()
class Home {
  @Get()
  home() { mark('Home.home'); }
}

@Controller('x')
class X {
  @Get()
  get() { mark('X.get'); }

  @Post()
  post() { mark('X.post'); }
}

@Module({ controllers: [Home, X] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(StrMw).forRoutes('*');
    consumer.apply(GetMw).forRoutes({ path: '*', method: RequestMethod.GET });
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['/'] });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_prefix-root');
}
bootstrap();
