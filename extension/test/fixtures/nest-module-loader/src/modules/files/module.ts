import { DynamicModule, Injectable, Module } from '@nestjs/common';
import { SubModule } from '../sub/module';

@Injectable()
export class FilesService {}

@Module({})
export class FilesModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isEnabled = false): Promise<DynamicModule> {
    const cacheKey = `files-${configs.IS_GET_CONTEXT}-${isEnabled}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;
    return this.cacheModule(cacheKey, {
      module: FilesModule,
      providers: [FilesService],
      exports: [FilesService],
    });
  }
}
