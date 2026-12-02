import { Body, CallHandler, CanActivate, Controller, ExecutionContext, Injectable, Module, NestInterceptor, PipeTransform, Post, UseGuards, UseInterceptors, UsePipes } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { mark, probe } from './harness';

@Injectable()
class ClassGuard1 implements CanActivate {
  canActivate(context: ExecutionContext) { mark('ClassGuard1'); return true; }
}

@Injectable()
class ClassGuard2 implements CanActivate {
  canActivate(context: ExecutionContext) { mark('ClassGuard2'); return true; }
}

@Injectable()
class MethodGuard implements CanActivate {
  canActivate(context: ExecutionContext) { mark('MethodGuard'); return true; }
}

@Injectable()
class OuterGuard implements CanActivate {
  canActivate(context: ExecutionContext) { mark('OuterGuard'); return true; }
}

@Injectable()
class InnerGuard implements CanActivate {
  canActivate(context: ExecutionContext) { mark('InnerGuard'); return true; }
}

@Injectable()
class ClassInter implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('ClassInter'); return next.handle(); }
}

@Injectable()
class MethodInter1 implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('MethodInter1'); return next.handle(); }
}

@Injectable()
class MethodInter2 implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { mark('MethodInter2'); return next.handle(); }
}

@Injectable()
class ClassPipe implements PipeTransform {
  transform(value: unknown) { mark('ClassPipe'); return value; }
}

@Injectable()
class MethodPipe1 implements PipeTransform {
  transform(value: unknown) { mark('MethodPipe1'); return value; }
}

@Injectable()
class MethodPipe2 implements PipeTransform {
  transform(value: unknown) { mark('MethodPipe2'); return value; }
}

@Controller('l')
@UseGuards(ClassGuard1, ClassGuard2)
@UseInterceptors(ClassInter)
@UsePipes(ClassPipe)
class Ctl {
  @Post()
  @UseGuards(MethodGuard)
  @UseInterceptors(MethodInter1, MethodInter2)
  @UsePipes(MethodPipe1, MethodPipe2)
  create(@Body() body: unknown) { mark('Ctl.create'); }

  @Post('stacked')
  @UseGuards(OuterGuard)
  @UseGuards(InnerGuard)
  stacked(@Body() body: unknown) { mark('Ctl.stacked'); }
}

@Module({ controllers: [Ctl] })
class Root {}

async function bootstrap() {
  const app = await NestFactory.create(Root, { logger: false });
  const server = await app.listen(0);
  await probe(server, 'local-enh');
}
bootstrap();
