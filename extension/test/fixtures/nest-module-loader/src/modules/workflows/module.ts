import { CanActivate, DynamicModule, Injectable, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

@Injectable()
export class WorkflowAccessGuard implements CanActivate {
  canActivate() { return true; }
}

@Module({})
export class WorkflowsModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isEnabled = false): Promise<DynamicModule> {
    return {
      module: WorkflowsModule,
      providers: [{ provide: APP_GUARD, useClass: WorkflowAccessGuard }],
    };
  }
}
