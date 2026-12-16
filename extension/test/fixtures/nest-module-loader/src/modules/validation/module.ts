import { CallHandler, DynamicModule, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SubModule } from '../sub/module';

@Injectable()
export class WarningsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { return next.handle(); }
}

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
