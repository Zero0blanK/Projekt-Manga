import { timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { ForbiddenError } from '../utils/customErrors.js';

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

function tokenMatches(supplied: string | undefined, expected: string): boolean {
  if (!supplied) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True only when the connection itself came directly from loopback without untrusted
 * reverse-proxy forwarding headers. If a local proxy forwards remote traffic over
 * 127.0.0.1 while `trust proxy` is disabled, those forwarding headers signal that the
 * client is NOT local and must not inherit loopback privileges. */
function isDirectLoopback(req: Request): boolean {
  if (!LOOPBACK.test(req.ip ?? '')) return false;
  const trustProxy = Boolean(req.app?.get?.('trust proxy'));
  if (!trustProxy) {
    const h = req.headers ?? {};
    if (h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip']) return false;
  }
  return true;
}

/** True for the server's own machine (direct loopback), or a caller holding `ADMIN_TOKEN`.
 * Always fails closed for remote clients: with no token set, only direct loopback qualifies. */
export function isHostRequest(req: Request): boolean {
  if (isDirectLoopback(req)) return true;
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return false;
  const header = req.headers['x-admin-token'];
  return tokenMatches(Array.isArray(header) ? header[0] : header, expected);
}

/** Guards routes that act on the host rather than on an account: the download folder,
 * installing extension code, restoring a backup, managing local models/torrents.
 *
 * Fail-closed: when `ADMIN_TOKEN` is unset, only direct loopback clients (the desktop app,
 * local browser on the host) are admitted. Remote clients always require a matching
 * `X-Admin-Token` header once `ADMIN_TOKEN` is configured. */
export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (isHostRequest(req)) return next();
  return next(new ForbiddenError('This action is only available from the server host'));
}
