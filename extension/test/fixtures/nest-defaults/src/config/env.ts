import * as Joi from 'joi';

export const envSchema = Joi.object({
  PORT: Joi.number().default(3000),
  ENABLE_HELMET: Joi.string().valid('true', 'false').default('false'),
  DISABLE_COMPRESSION: Joi.string().valid('true', 'false').default('false'),
});

export function bool(value: string | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : value === 'true';
}
