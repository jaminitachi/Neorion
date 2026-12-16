import { DynamicModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SubModule } from '../../common/sub-module';
import { AuditTrailInterceptor } from '../../common/interceptors';

export class AuditTrailModule extends SubModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    const cacheKey = 'AuditTrailModule';
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    return this.cacheModule(cacheKey, {
      module: AuditTrailModule,
      providers: [{ provide: APP_INTERCEPTOR, useClass: AuditTrailInterceptor }],
    });
  }
}
