import { applyDecorators, Body, Controller, Get, Module, Post, UseGuards, UseInterceptors } from '@nestjs/common';
import { Acl, Secured, Tagged } from './acl';
import { Unknown } from './missing';

export class LocalGuard {}
export class LocalInterceptor {}
const Local = () => applyDecorators(UseInterceptors(LocalInterceptor), UseGuards(LocalGuard));
const Broken = () => applyDecorators(UseGuards(LocalGuard), Unknown());

@Controller('docs')
@Acl('docs')
export class Docs {
  @Get('local')
  @Local()
  local() {}

  @Post('secured')
  @Secured()
  secured(@Body() body: unknown) {}

  @Get('tagged')
  @Tagged('t')
  tagged() {}

  @Get('broken')
  @Broken()
  broken() {}
}

@Module({ controllers: [Docs] })
export class Root {}
