// Minimal pino-compatible stand-in for the AIOStreams logger.
const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 } as const;
type Lvl = keyof typeof LEVELS;
const min = LEVELS[(process.env.LOG_LEVEL as Lvl) || 'info'] ?? 30;

export interface Logger {
  trace(a: unknown, b?: string): void;
  debug(a: unknown, b?: string): void;
  info(a: unknown, b?: string): void;
  warn(a: unknown, b?: string): void;
  error(a: unknown, b?: string): void;
}

export function createLogger(name: string): Logger {
  const emit = (lvl: Lvl) => (a: unknown, b?: string) => {
    if (LEVELS[lvl] < min) return;
    const msg = typeof a === 'string' ? a : b ?? '';
    const obj = typeof a === 'string' ? undefined : a;
    console.log(`[${lvl}] ${name}: ${msg}`, obj ? JSON.stringify(obj, (_k, v) => (v instanceof Error ? v.message : v)) : '');
  };
  return { trace: emit('trace'), debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}
