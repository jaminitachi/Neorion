import { Controller, Get, Injectable, MiddlewareConsumer, Module, NestMiddleware, Version, VERSION_NEUTRAL, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class DefaultMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('DefaultMw'); next(); }
}

@Injectable()
class NeutralMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('NeutralMw'); next(); }
}

@Injectable()
class MultiMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('MultiMw'); next(); }
}

@Injectable()
class PathMw implements NestMiddleware {
  use(req: unknown, res: unknown, next: () => void) { mark('PathMw'); next(); }
}

@Controller('d')
class D {
  @Get()
  get() { mark('D.get'); }

  @Get('pinned')
  @Version('3')
  pinned() { mark('D.pinned'); }
}

@Controller({ path: 'n', version: VERSION_NEUTRAL })
class N {
  @Get()
  get() { mark('N.get'); }
}

@Controller({ path: 'm', version: ['1', '2'] })
class M {
  @Get()
  get() { mark('M.get'); }
}

@Module({ controllers: [D, N, M] })
class Root {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(DefaultMw).forRoutes(D);
    consumer.apply(NeutralMw).forRoutes(N);
    consumer.apply(MultiMw).forRoutes(M);
    consumer.apply(PathMw).forRoutes('m');
  }
}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_versioning');
}
bootstrap();
