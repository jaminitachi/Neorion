import { Controller, Get } from '@nestjs/common';
import { HEALTH_PATH } from '../common/routes';

@Controller()
export class HealthController {
  @Get(HEALTH_PATH)
  check() {}
}
