import { Body, Controller, Headers, Injectable, Module, PipeTransform, Post, Query, Req, UsePipes } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class RoutePipe implements PipeTransform {
  transform(value: unknown) { mark('RoutePipe'); return value; }
}

@Injectable()
class BodyPipe implements PipeTransform {
  transform(value: unknown) { mark('BodyPipe'); return value; }
}

@Injectable()
class QueryPipe implements PipeTransform {
  transform(value: unknown) { mark('QueryPipe'); return value; }
}

@Controller('p')
class Ctl {
  @Post('one')
  @UsePipes(RoutePipe)
  one(@Req() request: unknown, @Body(BodyPipe) body: unknown, @Headers() headers: unknown) { mark('Ctl.one'); }

  @Post('two')
  two(@Body(BodyPipe) body: unknown, @Query('q', QueryPipe) query: unknown) { mark('Ctl.two'); }

  @Post('none')
  @UsePipes(RoutePipe)
  none(@Req() request: unknown, @Headers('origin') origin: string) { mark('Ctl.none'); }
}

@Module({ controllers: [Ctl] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  const server = await app.listen(0);
  await probe(server, 'param-pipes');
}
bootstrap();
