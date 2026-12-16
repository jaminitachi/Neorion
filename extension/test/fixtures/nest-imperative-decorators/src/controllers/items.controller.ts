import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Perm } from '~/access/access';
import { RateGuard, SessionGuard } from '~/guards/guards';

@UseGuards(RateGuard, SessionGuard)
@Controller()
export class ItemsController {
  @Perm('itemList', {
    scope: 'workspace',
  })
  @Get(['/api/v1/items/', '/api/v2/items/'])
  async list(@Query() q: Record<string, any>, @Req() req) {
    return [];
  }
}
