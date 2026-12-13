import { Controller, Get, Module } from '@nestjs/common';

@Controller('debug')
export class DebugController {
  @Get()
  dump() { return {}; }
}

@Module({ controllers: [DebugController] })
export class DebugModule {}
