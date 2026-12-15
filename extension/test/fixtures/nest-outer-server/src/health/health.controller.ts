import { Body, Controller, Get, Post } from '@nestjs/common';

@Controller('api/v1')
export class HealthController {
  @Get('health')
  health() {
    return { ok: true };
  }

  @Post('events')
  track(@Body() body: unknown) {
    return { received: !!body };
  }
}
