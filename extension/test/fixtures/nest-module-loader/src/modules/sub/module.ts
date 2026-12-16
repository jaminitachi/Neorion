import { DynamicModule } from '@nestjs/common';

export class SubModule {
  private static cache = new Map<string, DynamicModule>();

  static getCached(key: string): DynamicModule | undefined {
    return SubModule.cache.get(key);
  }

  static cacheModule(key: string, module: DynamicModule): DynamicModule {
    SubModule.cache.set(key, module);
    return module;
  }

  static async getProviders(configs: { IS_GET_CONTEXT: boolean }, name: string, kinds: string[]): Promise<Record<string, any>> {
    const providers: Record<string, any> = {};
    for (const kind of kinds) {
      providers[kind] = (await import(`../${name}/${kind}`))[kind];
    }
    return providers;
  }
}
