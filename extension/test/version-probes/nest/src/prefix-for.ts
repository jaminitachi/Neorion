import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class StrMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StrMw'); next(); }
}

@Injectable()
class CtlMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('CtlMw'); next(); }
}

@Injectable()
class AllMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('AllMw'); next(); }
}

@Injectable()
class GetMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('GetMw'); next(); }
}

@Controller('cats')
class Cats {
  @Get()
  list() { mark('Cats.list'); }

  @Get('sub')
  sub() { mark('Cats.sub'); }
}

@Module({ controllers: [Cats] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(StrMw).forRoutes('cats');
    consumer.apply(CtlMw).forRoutes(Cats);
    consumer.apply(AllMw).forRoutes({ path: 'cats', method: RequestMethod.ALL });
    consumer.apply(GetMw).forRoutes({ path: 'cats', method: RequestMethod.GET });
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  const server = await app.listen(0);
  await probe(server, 'prefix-for');
}
bootstrap();
