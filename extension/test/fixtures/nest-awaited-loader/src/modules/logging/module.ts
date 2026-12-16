import { DynamicModule, Injectable, Module } from '@nestjs/common';

@Injectable()
export class LoggingService {}

@Module({})
export class LoggingModule {
  static forRoot(): DynamicModule {
    return { module: LoggingModule, global: true, providers: [LoggingService], exports: [LoggingService] };
  }
}
