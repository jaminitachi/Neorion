import { Controller, Get } from '@nestjs/common';

@Controller()
export class RunsController {
  @Get('migration-status')
  status() {
    return [];
  }
}
