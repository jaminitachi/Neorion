import { Body, Controller, Get, MiddlewareConsumer, Module, NestModule, Post, UseGuards } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AdminGuard, AuthGuard, TimingInterceptor, TrimPipe, audit, stamp, trace } from './hooks';

@Controller('items')
export class Items {
  @Get(':id')
  @UseGuards(AuthGuard)
  show() {}

  @Post()
  create(@Body() body: unknown) {}
}

@Module({ controllers: [Items] })
class Root implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(trace).forRoutes(Items);
  }
}

async function bootstrap() {
  const adapter = new FastifyAdapter({ trustProxy: true });
  adapter.getInstance().addHook('onRequest', stamp);
  const app = await NestFactory.create<NestFastifyApplication>(Root, adapter);
  app
    .getHttpAdapter()
    .getInstance()
    .decorateReply('started', 0)
    .decorateRequest('user', null)
    .addHook('preHandler', (request, reply, done) => {
      if (!request.headers['x-skip']) reply.header('x-pre', '1');
      done();
    });
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', audit);
  app.enableCors();
  app.useGlobalInterceptors(new TimingInterceptor());
  app.useGlobalPipes(new TrimPipe());
  process.on('unhandledRejection', function (reason) {
    if (reason instanceof Error) return console.error(reason.message);
    console.error(reason);
  });
  if (process.argv.includes('--admin')) app.useGlobalGuards(new AdminGuard());
  await app.listen(3000, '0.0.0.0');
}
bootstrap();
