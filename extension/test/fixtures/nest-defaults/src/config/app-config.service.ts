import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { bool } from './env';

@Injectable()
export class AppConfigService {
  constructor(private readonly config: ConfigService) {}

  get helmetEnabled(): boolean {
    return this.config.get<string>('ENABLE_HELMET') === 'true';
  }

  get compressionEnabled(): boolean {
    return this.config.get<string>('DISABLE_COMPRESSION') !== 'true';
  }

  get isProduction(): boolean {
    return process.env.NODE_ENV === 'production';
  }

  isFeatureEnabled(flag: string): boolean {
    return bool(process.env[flag], false);
  }
}
