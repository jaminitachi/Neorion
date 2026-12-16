import { DynamicModule, MiddlewareConsumer, Module, NestModule, OnModuleInit } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { ModuleLoader } from './loader';
import { AppController, RunsController } from './controller';
import { AppService, SchedulerA, SchedulerB, ShutdownHook } from './service';
import { DelegationGuard } from '../../common/guards';
import { ScopeInterceptor, TokenScopeInterceptor } from '../../common/interceptors';
import { GateMiddleware, TraceMiddleware } from '../../common/middleware';
import { EDITIONS, getEdition } from '../../common/edition';
import { AuthzModule } from '../authz/module';
import { AbilityModule } from '../ability/module';
import { FilesModule } from '../files/module';
import { ValidationModule } from '../validation/module';
import { ItemsModule } from '../items/module';
import { OutboundModule } from '../outbound/module';
import { WorkflowsModule } from '../workflows/module';
import { MetricsModule } from '../metrics/module';

@Module({})
export class AppModule implements OnModuleInit, NestModule {
  constructor(private configService: ConfigService) {}

  onModuleInit() {}

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(GateMiddleware, TraceMiddleware).forRoutes('*'); // global
  }

  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    // Load static and dynamic modules
    const modules = await ModuleLoader.loadModules(configs);

    const baseImports = [
      await AuthzModule.register(configs),
      await AbilityModule.forRoot(configs),
      await FilesModule.register(configs, true),
      await ValidationModule.register(configs),
      await ItemsModule.register(configs, true),
    ];

    const conditionalImports = [];
    if (!configs.IS_GET_CONTEXT) {
      conditionalImports.push(await OutboundModule.register(configs, true));
    }
    if (getEdition() !== EDITIONS.Cloud) {
      if (!configs.IS_GET_CONTEXT) {
        conditionalImports.push(await WorkflowsModule.register(configs, true));
      }
    }
    if (process.env.ENABLE_METRICS === 'true') {
      conditionalImports.push(MetricsModule);
    }

    const imports = [...baseImports, ...conditionalImports];
    const schedulerProviders = configs.IS_GET_CONTEXT ? [] : [SchedulerA, SchedulerB];

    return {
      module: AppModule,
      imports: [DiscoveryModule, ...modules, ...imports],
      controllers: [AppController, RunsController],
      providers: [
        { provide: APP_GUARD, useClass: DelegationGuard },
        { provide: APP_INTERCEPTOR, useClass: ScopeInterceptor },
        { provide: APP_INTERCEPTOR, useClass: TokenScopeInterceptor },
        ShutdownHook,
        AppService,
        ...schedulerProviders,
      ],
    };
  }
}
