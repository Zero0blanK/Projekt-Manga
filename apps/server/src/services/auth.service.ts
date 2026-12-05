import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { SESSION_COOKIE_NAME, type DevicePlatform } from '@projekt-manga/types';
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
/** A fixed, valid-shaped bcrypt hash of no real password, compared against when the
 * looked-up account doesn't exist — without this, an unknown email returns instantly
 * (no bcrypt call) while a known one always pays the ~cost-12 compare before rejecting,
 * and that timing difference lets an attacker enumerate which emails have accounts
 * despite the identical error message either way. */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  'not-a-real-password-just-for-timing',
  BCRYPT_COST_FACTOR,
);
// 90 days: the desktop's offline auto-auth (apps/desktop) relies on not having to re-login
// often. Activity extends it (see the sliding renewal in auth.middleware.ts).
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export { SESSION_COOKIE_NAME };

/**
 * The session token is a bearer credential: whoever holds it is the account, so it gets
 * the same treatment as a password — the raw value goes to the browser and nowhere else,
 * and only its hash is stored.
 *
 * Storing the raw token as the `session` primary key would let anyone who can read the
 * database (a backup, a dump, a snapshot) impersonate every live session.
 *
 * SHA-256 with no salt or stretching is the right choice here, unlike for passwords: the
 * input is 32 bytes of CSPRNG output, so there is no dictionary to attack and nothing a
 * work factor would buy — while a slow hash would be paid on every authenticated
 * request.
 */
function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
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

/** One-time atomic copy of the shared anonymous state onto a brand-new account — only ever
 * runs for the very first account this server has had (see register's isFirstAccount
 * check), so the person who's been using the app anonymously doesn't lose their library
 * the moment they create an account.
 *
 * Runs inside a single Prisma transaction so a mid-claim failure rolls back everything
 * cleanly (in particular, anonymous `history` rows can never be half-claimed and then
 * cascade-deleted when rolling back the user row). */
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

/** `REGISTRATION=closed` leaves sign-up to the server's own machine or an `ADMIN_TOKEN`
 * holder, so an exposed server can't be joined by anyone who finds it. */
const registrationOpen = () => process.env.REGISTRATION?.trim().toLowerCase() !== 'closed';

/** `fromHost` is whether the request came from the server machine or an admin. The first
 * account only inherits the anonymous library then: on an exposed server, the first
 * stranger to register would otherwise walk away with the owner's data. */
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
      // Belt-and-suspenders: release any history rows before deleting the user so
      // `history.user` ON DELETE CASCADE can never destroy anonymous reading history.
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
  // Always runs a compare at the same cost factor, real account or not — see
  // DUMMY_PASSWORD_HASH's comment on why an early return here would leak account
  // existence through timing despite the identical error message either way.
  const passwordMatches = await bcrypt.compare(
    body.password,
    user?.password_hash ?? DUMMY_PASSWORD_HASH,
  );
  if (!user || !passwordMatches) {
    throw new UnauthorizedError('Incorrect email or password');
  }

  const { session, token } = await createSession(user.id, userAgent);
  return { user: toPublicUser(user), session, token };
};

/** Returns the stored row *and* the raw token, which exists only in this return value
 * and the Set-Cookie header it ends up in — it is never persisted. */
const createSession = async (user_id: string, userAgent?: string, device_id?: string) => {
  // Opportunistic sweep rather than a scheduler: logins are infrequent and this is a single
  // indexed delete, so it keeps the table bounded without another moving part. Never allowed
  // to fail a login — the session below is what the caller actually asked for.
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

/** Returns null for a missing/expired/invalid session rather than throwing — this is the
 * "who is this request from, if anyone" check every route can safely call. Takes the raw
 * cookie value; the stored key is its hash. */
const getSessionUser = async (sessionToken: string | undefined) => {
  if (!sessionToken) {
    return null;
  }

  const session = await sessionRepository.getByIdWithUser(hashSessionToken(sessionToken));
  if (!session) {
    return null;
  }

  if (session.expires_at.getTime() <= Date.now()) {
    // Self-healing: the row can never authenticate anything again, so drop it as it is
    // encountered rather than leaving it for the next login's sweep.
    await sessionRepository.deleteById(session.id);
    return null;
  }

  return { user: session.user, session };
};

/** Takes the raw cookie value rather than req.sessionId so a session that has already
 * expired — and therefore never reached req.sessionId — is still revoked on logout
 * instead of being left in the table. */
const logout = async (sessionToken: string | undefined) => {
  if (sessionToken) {
    await sessionRepository.deleteById(hashSessionToken(sessionToken));
  }
};

/** `currentSessionId` is the stored (hashed) id from req.sessionId, not a raw token —
 * it's compared against the primary key, so it must already be in stored form. */
const signOutOtherDevices = async (user_id: string, currentSessionId: string) => {
  return await sessionRepository.deleteAllExcept(user_id, currentSessionId);
};

const registerDevice = async (user_id: string, label: string, platform: DevicePlatform) => {
  return await deviceRepository.create({ user_id, label, platform });
};

/** Other sessions are revoked: changing a password is what someone does when they suspect
 * another device has it. The caller's own session stays signed in. */
const changePassword = async (
  user_id: string,
  currentSessionId: string,
  body: ChangePasswordBody,
) => {
  const user = await userRepository.getById(user_id);
  if (!user) {
    throw new NotFoundError('Account not found');
  }
  if (!(await bcrypt.compare(body.current_password, user.password_hash))) {
    throw new UnauthorizedError('Incorrect password');
  }
  await userRepository.setPasswordHash(
    user_id,
    await bcrypt.hash(body.new_password, BCRYPT_COST_FACTOR),
  );
  return await sessionRepository.deleteAllExcept(user_id, currentSessionId);
};

const deleteAccount = async (user_id: string, password: string) => {
  const user = await userRepository.getById(user_id);
  if (!user) {
    throw new NotFoundError('Account not found');
  }
  if (!(await bcrypt.compare(password, user.password_hash))) {
    throw new UnauthorizedError('Incorrect password');
  }
  await userRepository.deleteById(user_id);
  // The account's automatic backups are its reading history; they go with it.
  await removeOwnerBackups(user_id).catch((error) =>
    console.warn('[Backups] Could not remove backups for a deleted account:', error),
  );
};

const authService = {
  register,
  login,
  logout,
  signOutOtherDevices,
  getSessionUser,
  registerDevice,
  changePassword,
  deleteAccount,
  toPublicUser,
};

export default authService;
