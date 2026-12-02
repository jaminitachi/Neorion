import { Controller, Injectable, Module, PipeTransform, Post, RawBody } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class RawPipe implements PipeTransform {
  transform(value: unknown) { mark('RawPipe'); return value; }
}

@Controller('raw')
class Ctl {
  @Post()
  create(@RawBody(RawPipe) raw: Buffer) { mark('Ctl.create'); }
}

@Module({ controllers: [Ctl] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false, rawBody: true });
  const server = await app.listen(0);
  await probe(server, 'optional_rawbody');
}
bootstrap();
