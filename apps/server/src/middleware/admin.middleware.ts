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

/** True only when the TCP peer itself is loopback and the request carries no reverse-proxy
 * forwarding headers. A proxied request arriving over 127.0.0.1 is NOT a direct local host
 * call even when `trust proxy` is enabled (Express's `req.ip` ignores `X-Real-IP` and RFC
 * 7239 `Forwarded`, and `TRUST_PROXY=true` trusts arbitrary `X-Forwarded-For` headers), so
 * proxied admins must always authenticate with `X-Admin-Token`. */
export function isDirectLoopback(req: Request): boolean {
  if (!LOOPBACK.test(req.ip ?? '')) return false;
  if (req.socket?.remoteAddress && !LOOPBACK.test(req.socket.remoteAddress)) return false;
  const h = req.headers ?? {};
  if (
    h['x-forwarded-for'] ||
    h['forwarded'] ||
    h['x-real-ip'] ||
    h['cf-connecting-ip'] ||
    h['true-client-ip'] ||
    h['x-client-ip'] ||
    h['x-forwarded-host'] ||
    h['x-forwarded-proto'] ||
    h['via']
  ) {
    return false;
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

/** Guards changes to things every account shares, such as downloaded files: a signed-in
 * account or the server's own machine. On a hosted server this keeps out anyone who can
 * merely reach it; the desktop app is the host, so nothing changes there. */
export function requireAccountOrHost(req: Request, _res: Response, next: NextFunction) {
  if (req.user || isHostRequest(req)) return next();
  return next(new ForbiddenError('Sign in to change downloads on this server'));
}
/** Guards mutations to library/history/category/chapter state: allows signed-in accounts,
 * direct host loopback/admin callers, or explicit `ALLOW_ANONYMOUS_REMOTE=true` deployments. */
export function requireWriteIdentity(req: Request, _res: Response, next: NextFunction) {
  if (req.user || isHostRequest(req) || process.env.ALLOW_ANONYMOUS_REMOTE === 'true') {
    return next();
  }
  return next(new ForbiddenError('Sign in to modify data on this server'));
}
