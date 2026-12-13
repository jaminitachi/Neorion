import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { AppModuleLoader } from './app-module.loader';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { McpDelegationGuard } from './mcp-delegation.guard';
import { McpOAuthScopeInterceptor, PatScopeInterceptor } from './scope.interceptors';
import { MigrationRunsController } from './migration-runs.controller';
import { ShutdownHook } from './shutdown.hook';
import { DebugModule } from './debug.module';

@Module({})
export class AppModule {
  static async register(configs: { IS_GET_CONTEXT: boolean }): Promise<DynamicModule> {
    const modules = await AppModuleLoader.loadModules(configs);
    const imports = [
      ...(configs.IS_GET_CONTEXT ? [] : [ConfigModule.forRoot({ isGlobal: true })]),
      ...(process.env.ENABLE_DEBUG_ROUTES === 'true' ? [DebugModule] : []),
    ];
    return {
      module: AppModule,
      imports: [DiscoveryModule, ...modules, ...imports],
      controllers: [AppController, MigrationRunsController],
      providers: [
        { provide: APP_GUARD, useClass: McpDelegationGuard },
        { provide: APP_INTERCEPTOR, useClass: McpOAuthScopeInterceptor },
        { provide: APP_INTERCEPTOR, useClass: PatScopeInterceptor },
        ShutdownHook,
        AppService,
      ],
    };
  }
}
