import { isValidHttpUrl } from '../shadowrocket-spec';

// Match the existing policy editor limits. A comma would open a new option
// in a Shadowrocket group, and embedded credentials are not a probe address.
export const MIN_INTERVAL = 10;
export const MIN_TIMEOUT = 500;

export function validProbeAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) ||
      /[\s,\\"'\u0000-\u001f\u007f]/u.test(value) || !isValidHttpUrl(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}
