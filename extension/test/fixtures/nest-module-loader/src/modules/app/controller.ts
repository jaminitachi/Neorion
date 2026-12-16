import { Controller, Get, UseGuards } from '@nestjs/common';
import { FeatureAbilityGuard } from '../../common/guards';
import { AppService } from './service';

@Controller()
@UseGuards(FeatureAbilityGuard)
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('health')
  healthCheck() {
    return this.appService.health();
  }
}

@Controller()
export class RunsController {
  @Get('migration-status')
  migrationStatus() {
    return { pending: 0 };
  }
}
