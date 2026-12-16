import { Controller, DynamicModule, Get, Injectable, Module } from '@nestjs/common';
import { SubModule } from '../sub/module';

@Injectable()
export class OutboundService {}

@Controller('outbound')
export class OutboundController {
  @Get()
  list() { return []; }
}

@Module({})
export class OutboundModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isEnabled = false): Promise<DynamicModule> {
    const cacheKey = `outbound-${configs.IS_GET_CONTEXT}-${isEnabled}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;
    return this.cacheModule(cacheKey, {
      module: OutboundModule,
      controllers: [OutboundController],
      providers: [OutboundService],
      exports: [OutboundService],
    });
  }
}
