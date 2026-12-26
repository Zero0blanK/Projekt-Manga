import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSharedDataDir } from '../configs/env.js';

/**
 * Shared local session pointer stored beside `projektmanga.db` (`active-local-session.json`).
 *
 * Web (`http://localhost:3000`) and Desktop (`http://127.0.0.1:42100`) run on different
 * origins and browser engines, so they do not share HTTP cookies. When both point at the
 * same shared data directory on the same machine, this file stores ONLY the hashed session
 * primary key (`sessions.id`, never the raw cookie token) so loopback requests on either
 * client automatically stay signed in (and signed out) together.
 *
 * Strictly gated to direct loopback callers in `auth.middleware.ts` and `auth.controller.ts`
 * so remote LAN/WAN browsers never inherit the host's local session.
 */

const FILE_NAME = 'active-local-session.json';

function sessionPointerPath(): string {
  return path.join(resolveSharedDataDir(), FILE_NAME);
}

export function isSharedLocalSessionEnabled(): boolean {
  if (process.env.PROJEKT_MANGA_SHARED_SESSION_IN_TEST === '1') return true;
  return process.env.NODE_ENV !== 'test';
}

export function readActiveLocalSessionId(): string | null {
  try {
    const raw = fs.readFileSync(sessionPointerPath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { sessionId?: unknown }).sessionId === 'string'
    ) {
      const id = (parsed as { sessionId: string }).sessionId.trim();
      return id.length > 0 && id.length <= 256 ? id : null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[auth] Ignoring unreadable active-local-session.json');
    }
  }
  return null;
}

export function writeActiveLocalSessionId(sessionId: string): void {
  const trimmed = sessionId.trim();
  if (!trimmed) return;
  const target = sessionPointerPath();
  const dir = path.dirname(target);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ sessionId: trimmed, updatedAt: Date.now() }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.renameSync(temp, target);
    } catch {
      fs.copyFileSync(temp, target);
      try {
        fs.unlinkSync(temp);
      } catch {
        // best-effort cleanup
      }
    }
  } catch (error) {
    console.warn('[auth] Could not persist shared local session pointer:', error);
  }
}

export function clearActiveLocalSessionId(): void {
  try {
    fs.unlinkSync(sessionPointerPath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[auth] Could not clear shared local session pointer:', error);
    }
  }
}
