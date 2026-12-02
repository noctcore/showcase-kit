import type { ResolvedFreeze } from './types.js';
import { bool, checkKeys, describe, isObj, num, str, stringRecord, type Issues } from './validate.js';

export const FREEZE_KEYS = [
  'time',
  'timezone',
  'network',
  'userAgent',
  'localStorage',
  'pointer',
  'random',
  'reloadPerShot',
] as const;

const NETWORK_PREFIX = /^(https?|wss?):\/\/[^/\s]/;

function time(issues: Issues, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  let ms = Number.NaN;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'string' && value.trim() !== '') ms = Date.parse(value);
  else if (typeof value === 'number') ms = value;
  if (!Number.isFinite(ms)) {
    issues.add('freeze.time', `must be a Date, an ISO date string or epoch milliseconds, got ${describe(value)}`);
    return undefined;
  }
  return ms;
}

function timezone(issues: Issues, value: unknown): string | undefined {
  const zone = str(issues, 'freeze.timezone', value);
  if (zone === undefined) return undefined;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    issues.add('freeze.timezone', `is not an IANA time zone such as "UTC" or "Europe/Warsaw": "${zone}"`);
    return undefined;
  }
}

function network(issues: Issues, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (value === 'local-only') return [];
  if (isObj(value)) {
    checkKeys(issues, 'freeze.network', value, ['allow']);
    const { allow } = value;
    if (!Array.isArray(allow)) {
      issues.add('freeze.network.allow', `must be an array of URL prefixes, got ${describe(allow)}`);
      return [];
    }
    return allow.flatMap((entry: unknown, index) => {
      if (typeof entry === 'string' && NETWORK_PREFIX.test(entry)) return [entry];
      issues.add(
        `freeze.network.allow[${String(index)}]`,
        `must be a URL prefix starting with http://, https://, ws:// or wss://, got ${describe(entry)}`,
      );
      return [];
    });
  }
  issues.add('freeze.network', `must be "local-only" or { allow: [...] }, got ${describe(value)}`);
  return undefined;
}

function pointer(issues: Issues, value: unknown, viewport: { width: number; height: number }): ResolvedFreeze['pointer'] {
  if (value === undefined) return undefined;
  if (value === 'parked') return { x: viewport.width - 1, y: viewport.height - 1 };
  if (isObj(value)) {
    checkKeys(issues, 'freeze.pointer', value, ['x', 'y']);
    return {
      x: num(issues, 'freeze.pointer.x', value.x, 0, { min: 0, max: viewport.width - 1 }),
      y: num(issues, 'freeze.pointer.y', value.y, 0, { min: 0, max: viewport.height - 1 }),
    };
  }
  issues.add('freeze.pointer', `must be "parked" or { x, y }, got ${describe(value)}`);
  return undefined;
}

/** Check `freeze`; `undefined` when the config does not set it, so an unset block changes nothing. */
export function resolveFreeze(
  issues: Issues,
  value: unknown,
  viewport: { width: number; height: number },
): ResolvedFreeze | undefined {
  if (value === undefined) return undefined;
  if (!isObj(value)) {
    issues.add('freeze', `must be an object, got ${describe(value)}`);
    return undefined;
  }
  checkKeys(issues, 'freeze', value, FREEZE_KEYS);
  return {
    time: time(issues, value.time),
    timezone: timezone(issues, value.timezone),
    network: network(issues, value.network),
    userAgent: str(issues, 'freeze.userAgent', value.userAgent),
    localStorage: stringRecord(issues, 'freeze.localStorage', value.localStorage),
    pointer: pointer(issues, value.pointer, viewport),
    random:
      value.random === undefined
        ? undefined
        : num(issues, 'freeze.random', value.random, 0, { min: 0, max: 0xffffffff, integer: true }),
    reloadPerShot: bool(issues, 'freeze.reloadPerShot', value.reloadPerShot, false),
  };
}
