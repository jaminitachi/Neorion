import { Controller, Get, Module, VersioningType } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Controller({ path: 'q', version: '3' })
class Q {
  @Get()
  get() { mark('Q.get'); }
}

@Module({ controllers: [Q] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.enableVersioning({ type: VersioningType.URI, prefix: false });
  const server = await app.listen(0);
  await probe(server, 'optional_v8_versioning-noprefix');
}
bootstrap();
