import { DynamicModule } from '@nestjs/common';

export abstract class SubModule {
  private static readonly modules = new Map<string, DynamicModule>();

  protected static getCached(key: string): DynamicModule | undefined {
    return SubModule.modules.get(key);
  }

  protected static cacheModule(key: string, module: DynamicModule): DynamicModule {
    SubModule.modules.set(key, module);
    return module;
  }

  protected static async getProviders(configs: { IS_GET_CONTEXT: boolean }, name: string, kinds: string[]): Promise<Record<string, any>> {
    const providers: Record<string, any> = {};
    for (const kind of kinds) Object.assign(providers, await import(`../modules/${name}/${kind}`));
    return providers;
  }
}
