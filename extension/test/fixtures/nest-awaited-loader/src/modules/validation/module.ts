import { DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SubModule } from '../../common/sub-module';
import { WarningsInterceptor } from '../../common/interceptors';

export class ValidationModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    const { ValidationService } = await this.getProviders(configs, 'validation', ['service']);
    return {
      module: ValidationModule,
      global: true,
      providers: [ValidationService, { provide: APP_INTERCEPTOR, useClass: WarningsInterceptor }],
      exports: [ValidationService],
    };
  }
}
