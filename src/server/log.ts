import pino from 'pino';
import { tryGetConfig } from '@/server/config';

// tryGetConfig (never throws) is deliberate: the logger is imported at module load
// almost everywhere, so it must not depend on the config file being loadable. When
// config is unavailable, fall back to the NODE_ENV default.
export const log = pino({
  level: tryGetConfig()?.log.level ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  formatters: {
    level: (label) => ({ level: label }),
  },
  base: undefined,
});
