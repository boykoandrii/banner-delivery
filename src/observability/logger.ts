import pino from 'pino';
import type { ILogger } from '../ports/logger';

export interface LoggerOptions {
  readonly level: string;
  readonly pretty: boolean;
}

export const createLogger = (options: LoggerOptions): ILogger & pino.Logger =>
  pino({
    level: options.level,
    ...(options.pretty
      ? { transport: { target: 'pino/file', options: { destination: 1 } } }
      : {}),
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie'],
      censor: '[redacted]',
    },
    formatters: {
      level: (label) => ({ level: label }),
    },
  });
