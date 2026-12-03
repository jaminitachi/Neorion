import { Controller, Get, Version } from '@nestjs/common';

@Controller({ path: 'reports', version: ['1', '2'] })
export class ReportsController {
  @Get()
  list() { return []; }

  @Version('3')
  @Get('latest')
  latest() { return {}; }
}
