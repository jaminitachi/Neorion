import { DynamicModule, Injectable, Module } from '@nestjs/common';

@Injectable()
export class AuthzService {}

@Module({})
export class AuthzModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    return { module: AuthzModule, providers: [AuthzService], exports: [AuthzService] };
  }
}
