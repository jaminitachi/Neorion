import { DynamicModule, Injectable } from '@nestjs/common';
import { SubModule } from '../../common/sub-module';

@Injectable()
export class OutboundService {}

export class OutboundModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isMainImport = false): Promise<DynamicModule> {
    return { module: OutboundModule, providers: [OutboundService] };
  }
}
