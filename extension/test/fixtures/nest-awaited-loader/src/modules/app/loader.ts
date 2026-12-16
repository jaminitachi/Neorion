import { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { BullModule } from '@nestjs/bull';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ServeStaticModule } from '@nestjs/serve-static';
import { LoggerModule } from 'nestjs-pino';
import { OpenTelemetryModule } from 'nestjs-otel';
import { getImportPath } from '../../common/edition';
import { ReqCtxModule } from '../req-ctx/module';
import { GuardValidatorModule } from '../guard-validator/module';
import { LoggingModule } from '../logging/module';
import { RedisModule } from '../redis/module';

const mainDbOptions = { type: 'postgres' as const, url: process.env.DATABASE_URL };

export class ModuleLoader {
  static async loadModules(configs: { IS_GET_CONTEXT: boolean }): Promise<(DynamicModule | typeof GuardValidatorModule)[]> {
    const isTest = process.env.NODE_ENV === 'test';
    const getMainDBConnectionModule = (): DynamicModule => {
      return process.env.DISABLE_QUERY_LOGGING !== 'true'
        ? TypeOrmModule.forRootAsync({ useFactory: () => ({ ...mainDbOptions, logging: true }) })
        : TypeOrmModule.forRoot(mainDbOptions);
    };

    // Static imports that are always loaded
    const staticModules = [
      EventEmitterModule.forRoot({ wildcard: false }),
      ...(isTest || configs.IS_GET_CONTEXT ? [] : [ScheduleModule.forRoot()]),
      BullModule.forRoot({ redis: { host: process.env.REDIS_HOST } }),
      await ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
      LoggerModule.forRoot({
        pinoHttp: (() => {
          return { level: process.env.LOG_LEVEL || 'info' };
        })(),
      }),
      getMainDBConnectionModule(),
      TypeOrmModule.forRoot({ name: 'audit', type: 'postgres' }),
      ReqCtxModule,
      GuardValidatorModule,
      LoggingModule.forRoot(),
      RedisModule.forRoot(configs),
    ];

    if (process.env.ENABLE_OTEL === 'true') {
      staticModules.push(OpenTelemetryModule.forRoot({ metrics: { hostMetrics: true } }));
    }
    if (process.env.SERVE_CLIENT !== 'false' && process.env.NODE_ENV === 'production') {
      staticModules.unshift(ServeStaticModule.forRoot({ rootPath: 'frontend/build' }));
    }

    const dynamicModules: DynamicModule[] = [];
    if (!configs.IS_GET_CONTEXT) {
      try {
        if (process.env.LOG_FILE_PATH) {
          const { LogToFileModule } = await import(`${await getImportPath(configs.IS_GET_CONTEXT)}/log-to-file/module`);
          dynamicModules.push(await LogToFileModule.register(configs));
        }
        const { AuditModule } = await import(`${await getImportPath(configs.IS_GET_CONTEXT)}/audit/module`);
        dynamicModules.push(await AuditModule.register(configs));
      } catch (error) {
        console.error('Failed to load dynamic modules', error);
      }
    }

    return [...staticModules, ...dynamicModules];
  }
}
