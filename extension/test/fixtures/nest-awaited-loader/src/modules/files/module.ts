import { DynamicModule } from '@nestjs/common';
import { SubModule } from '../../common/sub-module';

export class FilesModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isMainImport = false): Promise<DynamicModule> {
    const cacheKey = `FilesModule:${isMainImport}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    const { FilesService } = await this.getProviders(configs, 'files', ['service']);
    return this.cacheModule(cacheKey, {
      module: FilesModule,
      providers: [FilesService],
      exports: [FilesService],
    });
  }
}
