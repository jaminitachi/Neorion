import { Injectable } from '@nestjs/common';
import { cleanEnv } from 'envalid';
import { environmentSchema, type Environment as Env } from './environment';

@Injectable()
export class AppConfigService {
  private readonly environment: Env;

  constructor() {
    this.environment = cleanEnv(process.env, environmentSchema);
  }

  get<K extends keyof Env>(key: K): Env[K] {
    return this.environment[key];
  }

  get logFormat(): string {
    return this.environment.LOG_FORMAT;
  }
}
