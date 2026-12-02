import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, Post, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class ExMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('ExMw'); next(); }
}

@Controller('cats')
class Cats {
  @Get('a')
  getA() { mark('Cats.getA'); }

  @Get(':id')
  getOne() { mark('Cats.getOne'); }

  @Post('a')
  postA() { mark('Cats.postA'); }

  @Post(':id')
  postOne() { mark('Cats.postOne'); }
}

@Module({ controllers: [Cats] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(ExMw).exclude('cats/a', { path: 'cats/:id', method: RequestMethod.GET }).forRoutes(Cats);
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  const server = await app.listen(0);
  await probe(server, 'mw-exclude-prefix');
}
bootstrap();
