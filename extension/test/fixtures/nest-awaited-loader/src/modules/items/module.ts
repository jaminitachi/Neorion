import { DynamicModule } from '@nestjs/common';
import { SubModule } from '../../common/sub-module';
import { AuditTrailModule } from '../audit-trail/module';
import { FilesModule } from '../files/module';

export class ItemsModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isMainImport = false): Promise<DynamicModule> {
    const cacheKey = `ItemsModule:${isMainImport}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    const { ItemsService } = await this.getProviders(configs, 'items', ['service']);
    return this.cacheModule(cacheKey, {
      module: ItemsModule,
      imports: [await AuditTrailModule.register(configs), await FilesModule.register(configs)],
      providers: [ItemsService],
      exports: [ItemsService],
    });
  }
}
