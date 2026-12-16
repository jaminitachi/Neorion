import { Controller, Get, Param, Req, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import { Perm } from '~/access/access';
import { DataRateGuard, QueryLimitInterceptor, SessionGuard } from '~/guards/guards';

@Controller()
@UseInterceptors(QueryLimitInterceptor)
@UseGuards(DataRateGuard, SessionGuard)
export class RecordsController {
  @Get('/api/v2/tables/:tableId/records')
  @Perm('dataList')
  async dataList(@Req() req, @Res() res, @Param('tableId') tableId: string) {
    return res.json([]);
  }
}
