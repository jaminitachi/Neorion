import { Controller, Get, UseGuards } from '@nestjs/common';
import { AppService } from './service';
import { FeatureAbilityGuard } from '../../common/guards';

@Controller()
@UseGuards(FeatureAbilityGuard)
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('health')
  healthCheck() {
    return { status: 'ok' };
  }
}
