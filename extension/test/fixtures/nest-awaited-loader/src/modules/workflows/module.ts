import { DynamicModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { SubModule } from '../../common/sub-module';
import { EditionGuard } from '../../common/guards';

export class WorkflowsModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }, isMainImport = false): Promise<DynamicModule> {
    const { WorkflowsService } = await this.getProviders(configs, 'workflows', ['service']);
    return {
      module: WorkflowsModule,
      providers: [WorkflowsService, { provide: APP_GUARD, useClass: EditionGuard }],
    };
  }
}
