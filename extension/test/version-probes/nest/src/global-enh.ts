import { Body, CallHandler, CanActivate, Controller, ExecutionContext, Injectable, Module, NestInterceptor, PipeTransform, Post } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE, NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class GuardA implements CanActivate {
  canActivate(context: ExecutionContext) { mark('GuardA'); return true; }
}

@Injectable()
class GuardB implements CanActivate {
  canActivate(context: ExecutionContext) { mark('GuardB'); return true; }
}

@Injectable()
class GuardRoot implements CanActivate {
  canActivate(context: ExecutionContext) { mark('GuardRoot'); return true; }
}

class StartGuard1 implements CanActivate {
  canActivate(context: ExecutionContext) { mark('StartGuard1'); return true; }
}

class StartGuard2 implements CanActivate {
  canActivate(context: ExecutionContext) { mark('StartGuard2'); return true; }
}

@Injectable()
class InterA implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('InterA'); return next.handle(); }
}

@Injectable()
class InterB implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('InterB'); return next.handle(); }
}

class StartInter implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('StartInter'); return next.handle(); }
}

@Injectable()
class PipeA implements PipeTransform {
  transform(value: unknown) { mark('PipeA'); return value; }
}

@Injectable()
class PipeB implements PipeTransform {
  transform(value: unknown) { mark('PipeB'); return value; }
}

class StartPipe implements PipeTransform {
  transform(value: unknown) { mark('StartPipe'); return value; }
}

@Controller('e')
class Ctl {
  @Post()
  create(@Body() body: unknown) { mark('Ctl.create'); }
}

@Module({
  providers: [
    { provide: APP_GUARD, useClass: GuardA },
    { provide: APP_INTERCEPTOR, useClass: InterA },
    { provide: APP_PIPE, useClass: PipeA }
  ]
})
class ModA {}

@Module({
  providers: [
    { provide: APP_GUARD, useClass: GuardB },
    { provide: APP_INTERCEPTOR, useClass: InterB },
    { provide: APP_PIPE, useClass: PipeB }
  ]
})
class ModB {}

@Module({
  imports: [ModA, ModB],
  controllers: [Ctl],
  providers: [{ provide: APP_GUARD, useClass: GuardRoot }]
})
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  app.useGlobalGuards(new StartGuard1());
  app.useGlobalInterceptors(new StartInter());
  app.useGlobalPipes(new StartPipe());
  app.useGlobalGuards(new StartGuard2());
  const server = await app.listen(0);
  await probe(server, 'global-enh');
}
bootstrap();
