import { DynamicModule, Injectable, Module } from '@nestjs/common';

@Injectable()
export class RedisService {}

@Module({})
export class RedisModule {
  static forRoot(configs: { IS_GET_CONTEXT: boolean }): DynamicModule {
    const module = { module: RedisModule, global: true, providers: [RedisService], exports: [RedisService] };
    return module;
  }
}
