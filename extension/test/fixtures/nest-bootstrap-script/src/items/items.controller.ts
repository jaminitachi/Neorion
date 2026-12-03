import { Controller, Get, Param, Post } from '@nestjs/common';
import { ItemPaths, Section } from '../common/routes';

@Controller(Section.Items)
export class ItemsController {
  @Get(ItemPaths.list)
  list() {}

  @Get(ItemPaths.byId)
  show(@Param('id') id: string) {}

  @Get(`${ItemPaths.byId}/history`)
  history(@Param('id') id: string) {}

  @Post()
  create() {}
}
