import { z } from 'zod';

const numberFromEnv = (fallback: number): z.ZodDefault<z.ZodNumber> =>
  z.coerce.number().int().positive().default(fallback);

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  // 7400 rather than 3000: nothing in this project should bind a port that
  // another local stack is likely to already own.
  PORT: numberFromEnv(7400),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),

  DATABASE_URL: z.string().url(),
  DB_POOL_MAX: numberFromEnv(10),
  DB_STATEMENT_TIMEOUT_MS: numberFromEnv(2000),

  REDIS_URL: z.string().url(),
  REDIS_COMMAND_TIMEOUT_MS: numberFromEnv(100),

  L1_TTL_MS: numberFromEnv(5000),
  L1_MAX_ENTRIES: numberFromEnv(1000),

  L2_TTL_SECONDS: numberFromEnv(60),

  CDN_MAX_AGE_SECONDS: numberFromEnv(60),
  CDN_STALE_WHILE_REVALIDATE_SECONDS: numberFromEnv(300),

  CB_FAILURE_THRESHOLD: numberFromEnv(5),
  CB_RESET_TIMEOUT_MS: numberFromEnv(10_000),

  RATE_LIMIT_MAX: numberFromEnv(1000),
  RATE_LIMIT_WINDOW_MS: numberFromEnv(60_000),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
});

export type Env = z.infer<typeof envSchema>;

/** Parsed once at boot and fails loudly: a bad TTL should crash the pod, not
 *  silently change cache behaviour under load. */
export const loadEnv = (source: NodeJS.ProcessEnv = process.env): Env => {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  return parsed.data;
};
