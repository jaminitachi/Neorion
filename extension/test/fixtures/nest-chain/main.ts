import {
  All, applyDecorators, Controller, Get, Module, Param, Post, RequestMethod,
  UseGuards, UseInterceptors, UsePipes
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE, NestFactory } from '@nestjs/core';

class ProviderGuard {}
class StartupGuard {}
class ClassGuard {}
class FirstGuard {}
class LastGuard {}
class ProviderInterceptor {}
class StartupInterceptor {}
class ClassInterceptor {}
class MethodInterceptor {}
class ProviderPipe {}
class StartupPipe {}
class ClassPipe {}
class MethodPipe {}
class InputPipe {}
class MemberMiddleware {}
class SecondMiddleware {}
class ControllerMiddleware {}
class WildcardMiddleware {}
class NeverMiddleware {}
function startup() {}
function mounted() {}
function decorate() { return applyDecorators(UseGuards(FirstGuard), UseInterceptors(MethodInterceptor)); }
function opaque() { return () => {}; }

@Controller('records')
@UseGuards(ClassGuard)
@UseInterceptors(ClassInterceptor)
@UsePipes(ClassPipe)
class Records {
  @Get('member/read')
  @decorate()
  @UseGuards(LastGuard)
  @UsePipes(new MethodPipe())
  read(@Param('key', InputPipe) key: string) {}

  @Post('member/read')
  write() {}

  @Get('member/exempt')
  exempt() {}

  @Get('open')
  @opaque()
  open() {}

  @All('wild/example')
  wildcard() {}
}

@Controller('detached')
class Detached {
  @Get()
  hidden() {}
}

@Module({controllers: [Detached]})
class DetachedModule {
  configure(consumer) {
    consumer.apply(NeverMiddleware).forRoutes('*');
  }
}

const route = {path: 'records/member/:key', method: RequestMethod.GET};
const stack = [MemberMiddleware, SecondMiddleware];
@Module({
  controllers: [Records],
  providers: [
    {provide: APP_GUARD, useClass: ProviderGuard},
    {provide: APP_INTERCEPTOR, useClass: ProviderInterceptor},
    {provide: APP_PIPE, useClass: ProviderPipe}
  ]
})
class Feature {
  configure(consumer) {
    consumer.apply(...stack).exclude('/api/records/member/exempt').forRoutes(route);
    consumer.apply(ControllerMiddleware).exclude('/api/records/open').forRoutes(Records);
    consumer.apply(WildcardMiddleware).forRoutes('records/wild/*');
  }
}

@Module({imports: [Feature]})
class Root {}

async function bootstrap() {
  const appOptions = {cors: true};
  const app = await NestFactory.create(Root, appOptions);
  app.use(startup);
  app.use('/api/records/member', mounted);
  app.enableCors({origin: '*'});
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new StartupGuard());
  app.useGlobalInterceptors(new StartupInterceptor());
  app.useGlobalPipes(new StartupPipe());
  await app.listen(3000);
}
bootstrap();
