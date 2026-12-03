import { Injectable } from '@nestjs/common';
import { bool, cleanEnv, port } from 'envalid';

const validators = {
  PORT: port({ default: 3000 }),
  ENABLE_HEADERS: bool({ default: false }),
};

type Env = ReturnType<typeof cleanEnv<typeof validators>>;

@Injectable()
export class AppConfigService {
  private readonly env: Env;

  constructor() {
    this.env = cleanEnv(process.env, validators);
  }

  get<K extends keyof Env>(key: K): Env[K] {
    return this.env[key];
  }
}
