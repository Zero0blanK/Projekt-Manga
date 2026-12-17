import type { Response } from 'express';
import { SESSION_COOKIE_NAME, SESSION_TTL_MS } from '../services/auth.service.js';

/** Returns whether session cookies carry the `Secure` attribute (defaults to true in production). */
export function isSessionCookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === 'false') return false;
  if (process.env.COOKIE_SECURE === 'true') return true;
  return process.env.NODE_ENV === 'production';
}

function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: isSessionCookieSecure(),
    sameSite: 'lax' as const,
    path: '/',
  };
}

/** Sets (or renews) the session cookie for the full session lifetime. */
export function writeSessionCookie(res: Response, sessionToken: string) {
  res.cookie(SESSION_COOKIE_NAME, sessionToken, {
    ...baseCookieOptions(),
    maxAge: SESSION_TTL_MS,
  });
}

/** Clears the session cookie using the exact security attributes it was set with. */
export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions());
}
