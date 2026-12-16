import { DynamicModule, Module } from '@nestjs/common';
import { SubModule } from '../sub/module';
import { AuditTrailModule } from '../audit-trail/module';

@Module({})
export class ItemsModule extends SubModule {
  static async register(config: { IS_GET_CONTEXT: boolean }, isEnabled = false): Promise<DynamicModule> {
    const cacheKey = `items-${config.IS_GET_CONTEXT}-${isEnabled}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;
    const { ItemsService } = await this.getProviders(config, 'items', ['service']);
    return this.cacheModule(cacheKey, {
      module: ItemsModule,
      imports: [await AuditTrailModule.register(config)],
      providers: [ItemsService],
    });
  }
}
