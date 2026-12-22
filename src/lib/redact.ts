import { inspect } from 'node:util';

// telegram bot tokens sit inside api urls (https://api.telegram.org/bot<id>:<secret>/...)
// and end up in fetch error messages
const PATTERNS: Array<[RegExp, string]> = [
  [/(bot\d{5,}:)[A-Za-z0-9_-]{20,}/g, '$1<redacted>'],
  [/\b(\d{5,}:)AA[A-Za-z0-9_-]{30,}\b/g, '$1<redacted>'],
];

export function redactSecrets(s: string): string {
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

let installed = false;

// every console line the gateway writes goes through the redactor, whatever logged it
export function installConsoleRedaction(): void {
  if (installed) return;
  installed = true;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args.map(a => {
        if (typeof a === 'string') return redactSecrets(a);
        if (a instanceof Error || (a && typeof a === 'object')) {
          const s = inspect(a, { depth: 4, breakLength: 120 });
          const r = redactSecrets(s);
          return r === s ? a : r;
        }
        return a;
      }));
    };
  }
}
