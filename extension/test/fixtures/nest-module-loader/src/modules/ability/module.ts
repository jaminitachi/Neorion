import { DynamicModule, Injectable, Module } from '@nestjs/common';

@Injectable()
export class AbilityFactory {}

@Module({})
export class AbilityModule {
  static async forRoot(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    const module = {
      module: AbilityModule,
      global: true,
      providers: [AbilityFactory],
      exports: [AbilityFactory],
    };
    return module;
  }
}
