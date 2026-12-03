import { Body, Controller, Get, Param, Post, Version } from '@nestjs/common';

@Controller('items')
export class ItemsController {
  @Get(':id')
  findOne(@Param('id') id: string) { return { id }; }

  @Version('2')
  @Post()
  create(@Body() body: unknown) { return body; }
}
