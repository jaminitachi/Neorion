import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class StarMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StarMw'); next(); }
}

@Injectable()
class HealthMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('HealthMw'); next(); }
}

@Injectable()
class StrMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StrMw'); next(); }
}

@Injectable()
class GetMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('GetMw'); next(); }
}

@Controller('health')
class Health {
  @Get()
  check() { mark('Health.check'); }
}

@Controller('cats')
class Cats {
  @Get()
  list() { mark('Cats.list'); }
}

@Module({ controllers: [Health, Cats] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(StarMw).forRoutes('*');
    consumer.apply(HealthMw).forRoutes(Health);
    consumer.apply(StrMw).forRoutes('health');
    consumer.apply(GetMw).forRoutes({ path: 'health', method: RequestMethod.GET });
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['health'] });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_prefix-excluded');
}
bootstrap();
