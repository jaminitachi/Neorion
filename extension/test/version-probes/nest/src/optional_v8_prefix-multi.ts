import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// Each prefix exclusion can be a separate mount for `forRoutes('*')`, so a
// path under two of them can run the middleware twice.
@Injectable()
class StarMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StarMw'); next(); }
}

@Controller('health')
class Health {
  @Get()
  root() { mark('Health.root'); }

  @Get('check')
  check() { mark('Health.check'); }
}

@Controller('o')
class Other {
  @Get()
  list() { mark('Other.list'); }
}

@Module({ controllers: [Health, Other] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(StarMw).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['health', 'health/check'] });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_prefix-multi');
}
bootstrap();
