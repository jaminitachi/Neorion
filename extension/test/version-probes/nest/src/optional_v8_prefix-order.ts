import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

// Nest registers each middleware of apply() on every mount before the next
// one, so a path under two prefix exclusions runs StarMw, StarMw, AuditMw,
// AuditMw.
@Injectable()
class StarMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('StarMw'); next(); }
}

@Injectable()
class AuditMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('AuditMw'); next(); }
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
    consumer.apply(StarMw, AuditMw).forRoutes('*');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api', { exclude: ['health', 'health/check'] });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_prefix-order');
}
bootstrap();
