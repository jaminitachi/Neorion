import { bool, cleanEnv, port, str } from 'envalid';

export const environmentSchema = {
  PORT: port({ default: 3000 }),
  FEATURE_A: bool({ default: false }),
  FEATURE_B: bool({ default: false }),
  AUDIT_LOG: bool({ default: true }),
  LOG_FORMAT: str({ default: 'json' }),
};

export type Environment = ReturnType<typeof loadEnvironment>;

export function loadEnvironment() {
  return cleanEnv(process.env, environmentSchema);
}
