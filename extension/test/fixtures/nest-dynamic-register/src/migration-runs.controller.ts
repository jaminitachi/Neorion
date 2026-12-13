import { Controller, Get } from '@nestjs/common';

@Controller('migration-runs')
export class MigrationRunsController {
  @Get()
  list() { return []; }
}
