import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { promisify } from 'node:util';
import { SESSION_COOKIE_NAME, type DevicePlatform } from '@projekt-manga/types';

const pbkdf2Async = promisify(crypto.pbkdf2);
import prisma from '../configs/prisma.config.js';
import userRepository from '../repositories/user.repository.js';
import sessionRepository from '../repositories/session.repository.js';
import deviceRepository from '../repositories/device.repository.js';
import { isContentKind, isShelfStatus } from '@projekt-manga/types';
import { canonicalCategoryKey } from '../repositories/category.repository.js';
import {
  DuplicateResourceError,
  ForbiddenError,
  UnauthorizedError,
  NotFoundError,
} from '../utils/customErrors.js';
import { removeOwnerBackups } from '../utils/backupStore.js';
import type { RegisterBody, LoginBody, ChangePasswordBody } from '@projekt-manga/schemas';

const BCRYPT_COST_FACTOR = 12;
// Constant-time bcrypt target for unknown emails to prevent account enumeration via timing.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'not-a-real-password-just-for-timing',
  BCRYPT_COST_FACTOR,
);
// 90 days; sliding renewal in auth.middleware.ts extends active sessions.
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export { SESSION_COOKIE_NAME };

// Hash 32-byte CSPRNG tokens with SHA-256 so DB leaks don't expose live bearer tokens.
function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Verifies passwords created by either Node (bcrypt) or Rust pm-server (pbkdf2$iters$salt$hash). */
export async function verifyPasswordHash(password: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const iters = Number.parseInt(parts[1] ?? '', 10);
    if (!Number.isFinite(iters) || iters < 1000 || iters > 1_000_000) return false;
    try {
      const salt = Buffer.from(parts[2] ?? '', 'base64');
      const expected = Buffer.from(parts[3] ?? '', 'base64');
      if (salt.length === 0 || expected.length === 0) return false;
      const actual = await pbkdf2Async(password, salt, iters, expected.length, 'sha256');
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  return await bcrypt.compare(password, storedHash);
}

function toPublicUser(user: {
  id: string;
  email: string;
  display_name: string | null;
  created_at: Date;
}) {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    created_at: user.created_at,
  };
}

// One-time atomic migration of anonymous library/reading data onto the first host-registered account.
const claimExistingAnonymousData = async (user_id: string) => {
  await prisma.$transaction(
    async (tx) => {
      const [
        libraryMangas,
        mangaStates,
        chaptersWithState,
        anonymousCategories,
        anonymousOverrides,
        anonymousLinks,
        anonymousChannels,
        anonymousTranslation,
      ] = await Promise.all([
        tx.manga.findMany({ where: { in_library: true }, select: { id: true } }),
        tx.manga_library.findMany(),
        tx.chapter.findMany({
          where: {
            OR: [
              { is_read: true },
              { last_page_read: { gt: 0 } },
              { last_position_sec: { gt: 0 } },
              { is_bookmark: true },
            ],
          },
          select: {
            id: true,
            is_read: true,
            is_bookmark: true,
            last_page_read: true,
            last_position_sec: true,
          },
        }),
        tx.category.findMany({
          where: { user_id: null },
          include: { manga_category: { select: { manga_id: true } } },
        }),
        Promise.resolve(tx.manga_override?.findMany?.({ where: { user_id: null } })).then(
          (r) => r ?? [],
        ),
        Promise.resolve(tx.manga_link?.findMany?.({ where: { user_id: null } })).then(
          (r) => r ?? [],
        ),
        Promise.resolve(tx.notification_channel?.findMany?.({ where: { user_id: null } })).then(
          (r) => r ?? [],
        ),
        Promise.resolve(tx.translation_setting?.findFirst?.({ where: { user_id: null } })).then(
          (r) => r ?? null,
        ),
      ]);

      const categoryAssignments: { user_id: string; manga_id: string; category_id: string }[] = [];
      for (const { name, kind, manga_category } of anonymousCategories) {
        const resolvedKind = isContentKind(kind) ? kind : 'manga';
        const key = canonicalCategoryKey(name);
        let own = await tx.category.findFirst({
          where: { user_id, kind: resolvedKind, key },
        });
        if (!own) {
          own = await tx.category.create({
            data: { user_id, kind: resolvedKind, key, name: name.trim() },
          });
        }
        for (const { manga_id } of manga_category) {
          categoryAssignments.push({ user_id, manga_id, category_id: own.id });
        }
      }

      if (libraryMangas.length > 0) {
        await tx.user_library.createMany({
          data: libraryMangas.map((m) => ({ user_id, manga_id: m.id })),
        });
      }

      if (mangaStates.length > 0) {
        await tx.user_manga_state.createMany({
          data: mangaStates.map((s) => ({
            user_id,
            manga_id: s.manga_id,
            is_bookmarked: s.is_bookmarked,
            shelf_status: isShelfStatus(s.shelf_status) ? s.shelf_status : null,
            notification_read: s.notification_read,
          })),
        });
      }

      if (chaptersWithState.length > 0) {
        await tx.user_chapter_state.createMany({
          data: chaptersWithState.map((c) => ({
            user_id,
            chapter_id: c.id,
            is_read: c.is_read,
            is_bookmark: c.is_bookmark,
            last_page_read: c.last_page_read,
            ...(c.last_position_sec !== undefined
              ? { last_position_sec: c.last_position_sec }
              : {}),
          })),
        });
      }

      if (categoryAssignments.length > 0) {
        await tx.user_manga_category.createMany({ data: categoryAssignments });
      }

      if (anonymousOverrides.length > 0) {
        await tx.manga_override.createMany({
          data: anonymousOverrides.map((o) => ({
            manga_id: o.manga_id,
            user_id,
            title: o.title,
            author: o.author,
            description: o.description,
            status: o.status,
            cover_path: o.cover_path,
            anilist_id: o.anilist_id,
          })),
        });
      }

      if (anonymousLinks.length > 0) {
        await tx.manga_link.createMany({
          data: anonymousLinks.map((l) => ({
            user_id,
            primary_id: l.primary_id,
            linked_id: l.linked_id,
            priority: l.priority,
          })),
        });
      }

      if (anonymousChannels.length > 0) {
        await tx.notification_channel.createMany({
          data: anonymousChannels.map((ch) => ({
            user_id,
            kind: ch.kind,
            name: ch.name,
            target_encrypted: ch.target_encrypted,
            enabled: ch.enabled,
          })),
        });
      }

      if (anonymousTranslation) {
        await tx.translation_setting.create({
          data: {
            id: `user:${user_id}`,
            user_id,
            provider: anonymousTranslation.provider,
            url: anonymousTranslation.url,
            key_encrypted: anonymousTranslation.key_encrypted,
          },
        });
      }

      await tx.history.updateMany({
        where: { user_id: null },
        data: { user_id, sync_updated_at: new Date() },
      });
    },
    { timeout: 30_000 },
  );
};

const registrationOpen = () => process.env.REGISTRATION?.trim().toLowerCase() !== 'closed';

/** Registers a user; `fromHost` gates `REGISTRATION=closed` and first-account data claiming. */
const register = async (body: RegisterBody, fromHost: boolean, userAgent?: string) => {
  if (!registrationOpen() && !fromHost) {
    throw new ForbiddenError('Registration is closed on this server');
  }

  const existing = await userRepository.getByEmail(body.email);
  if (existing) {
    throw new DuplicateResourceError('An account with this email already exists');
  }

  const password_hash = await bcrypt.hash(body.password, BCRYPT_COST_FACTOR);
  const { user, isFirstAccount } = await userRepository
    .createAndCheckFirstAccount({
      email: body.email,
      password_hash,
      display_name: body.display_name,
    })
    .catch((error: unknown) => {
      // Two registrations for one address racing past the check above.
      if ((error as { code?: unknown } | null)?.code === 'P2002') {
        throw new DuplicateResourceError('An account with this email already exists');
      }
      throw error;
    });

  if (isFirstAccount && fromHost) {
    try {
      await claimExistingAnonymousData(user.id);
    } catch (error) {
      // Release history rows before deleting user so ON DELETE CASCADE cannot wipe anonymous history.
      await prisma.history
        .updateMany({ where: { user_id: user.id }, data: { user_id: null } })
        .catch(() => undefined);
      await userRepository.deleteById(user.id).catch(() => undefined);
      throw error;
    }
  }

  const { session, token } = await createSession(user.id, userAgent);
  return { user: toPublicUser(user), session, token };
};

const login = async (body: LoginBody, userAgent?: string) => {
  const user = await userRepository.getByEmail(body.email);
  const passwordMatches = await verifyPasswordHash(
    body.password,
    user?.password_hash ?? DUMMY_PASSWORD_HASH,
  );
  if (!user || !passwordMatches) {
    throw new UnauthorizedError('Incorrect email or password');
  }

  const { session, token } = await createSession(user.id, userAgent);
  return { user: toPublicUser(user), session, token };
};

const createSession = async (user_id: string, userAgent?: string, device_id?: string) => {
  await sessionRepository.deleteExpired().catch(() => 0);

  const token = generateSessionToken();
  const expires_at = new Date(Date.now() + SESSION_TTL_MS);
  const session = await sessionRepository.create({
    id: hashSessionToken(token),
    user_id,
    device_id: device_id ?? null,
    user_agent: userAgent ?? null,
    expires_at,
  });
  return { session, token };
};

/** Resolves a stored hashed session id directly to `{ user, session }`, or null if missing/expired. */
const getSessionUserById = async (sessionId: string | undefined) => {
  if (!sessionId) {
    return null;
  }

  const session = await sessionRepository.getByIdWithUser(sessionId);
  if (!session) {
    return null;
  }

  if (session.expires_at.getTime() <= Date.now()) {
    await sessionRepository.deleteById(session.id);
    return null;
  }

  return { user: session.user, session };
};

/** Resolves a raw session cookie token to `{ user, session }`, or null if missing/expired. */
const getSessionUser = async (sessionToken: string | undefined) => {
  if (!sessionToken) {
    return null;
  }
  return await getSessionUserById(hashSessionToken(sessionToken));
};

/** Revokes a session by stored hashed session id. */
const logoutById = async (sessionId: string | undefined) => {
  if (sessionId) {
    await sessionRepository.deleteById(sessionId);
  }
};

/** Revokes a session by raw cookie token (even if already expired). */
const logout = async (sessionToken: string | undefined) => {
  if (sessionToken) {
    await sessionRepository.deleteById(hashSessionToken(sessionToken));
  }
};

/** Revokes all sessions for `user_id` except `currentSessionId` (stored hashed ID). */
const signOutOtherDevices = async (user_id: string, currentSessionId: string) => {
  return await sessionRepository.deleteAllExcept(user_id, currentSessionId);
};

const registerDevice = async (user_id: string, label: string, platform: DevicePlatform) => {
  return await deviceRepository.create({ user_id, label, platform });
};

/** Updates the signed-in user's server-stored display name. */
const updateProfile = async (user_id: string, display_name: string | null) => {
  const updated = await userRepository.setDisplayName(user_id, display_name);
  return toPublicUser(updated);
};

/** Changes password after verifying the current password. */
const changePassword = async (user_id: string, body: ChangePasswordBody) => {
  const user = await userRepository.getById(user_id);
  if (!user) {
    throw new NotFoundError('Account not found');
  }
  if (!(await verifyPasswordHash(body.current_password, user.password_hash))) {
    throw new UnauthorizedError('Incorrect password');
  }
  await userRepository.setPasswordHash(
    user_id,
    await bcrypt.hash(body.new_password, BCRYPT_COST_FACTOR),
  );
};

/** Issues a fresh session and revokes all prior sessions for the account. */
const rotateSession = async (user_id: string, userAgent?: string) => {
  const { session, token } = await createSession(user_id, userAgent);
  const revoked = await sessionRepository.deleteAllExcept(user_id, session.id);
  return { revoked, token };
};

const deleteAccount = async (user_id: string, password: string) => {
  const user = await userRepository.getById(user_id);
  if (!user) {
    throw new NotFoundError('Account not found');
  }
  if (!(await verifyPasswordHash(password, user.password_hash))) {
    throw new UnauthorizedError('Incorrect password');
  }
  await userRepository.deleteById(user_id);
  await removeOwnerBackups(user_id).catch((error) =>
    console.warn('[Backups] Could not remove backups for a deleted account:', error),
  );
};

const authService = {
  register,
  login,
  logout,
  logoutById,
  signOutOtherDevices,
  getSessionUser,
  getSessionUserById,
  registerDevice,
  updateProfile,
  changePassword,
  rotateSession,
  deleteAccount,
  toPublicUser,
};

export default authService;
