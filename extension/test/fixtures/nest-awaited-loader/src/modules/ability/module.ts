import { DynamicModule, Injectable, Module } from '@nestjs/common';

@Injectable()
export class AbilityService {}

@Module({})
export class AbilityModule {
  static async forRoot(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    return { module: AbilityModule, global: true, providers: [AbilityService], exports: [AbilityService] };
  }
}
