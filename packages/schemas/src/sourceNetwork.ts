import { z } from 'zod';

/** Printable ASCII only, so a configured User-Agent can never carry a header break. */
export const sourceUserAgentSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[\x20-\x7e]+$/, 'User-Agent must be printable ASCII');

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/i.test(host) ||
      host.startsWith('ff') ||
      host.startsWith('64:ff9b:') ||
      host.startsWith('::ffff:') ||
      /^::\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      /^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(host)
    );
  }
  return false;
}

/** An https resolver URL without credentials or private/loopback hosts. */
export const dohUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((raw) => {
    try {
      const url = new URL(raw);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !isPrivateOrLocalHost(url.hostname)
      );
    } catch {
      return false;
    }
  }, 'DNS over HTTPS URL must be a public https URL without credentials');

/** null turns a setting off, overriding the environment default; omitted leaves it. */
export const updateSourceNetworkConfigBodySchema = z
  .object({
    userAgent: sourceUserAgentSchema.nullable().optional(),
    dohUrl: dohUrlSchema.nullable().optional(),
  })
  .strict();

export type UpdateSourceNetworkConfigBody = z.infer<typeof updateSourceNetworkConfigBodySchema>;
