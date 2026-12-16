import { CallHandler, DynamicModule, ExecutionContext, Injectable, Module, NestInterceptor } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

@Injectable()
export class AuditTrailInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) { return next.handle(); }
}

@Module({})
export class AuditTrailModule {
  static async register(config: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    return {
      module: AuditTrailModule,
      providers: [{ provide: APP_INTERCEPTOR, useClass: AuditTrailInterceptor }],
    };
  }
}
