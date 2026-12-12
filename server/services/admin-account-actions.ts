import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { log, errInfo } from "@/server/log";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { revokeAllSessions } from "@/server/services/account-moderation";
import { refreshUserSessionCache } from "@/server/auth/refresh-user-sessions";
import { sendEmail } from "@/server/email/send";
import { Prisma } from "@/server/db/generated/client";
import { RESERVED_FOR_GROUP_MENTIONS, validateUsernameFormat } from "@/lib/username";

/**
 * Backoffice Step 4.2 — account actions support takes from the backoffice's
 * person page (`ADMIN_CONSOLE.md` §20, §24 and sessions). Suspend / freeze,
 * the username-limit reset and the two-factor reset already had services
 * (`account-moderation.ts`, `username.ts`, `two-factor.ts`); this file adds:
 *
 * - `adminRevokeSessions()`: end every session (`users.security`);
 * - `adminRenameUsername()`: give a person another username without using up
 *   their own change (`users.profile`), e.g. one that took a name now reserved
 *   for group mentions; the person is emailed;
 * - `listReservedUsernameConflicts()`: what
 *   `scripts/list-reserved-username-conflicts.mjs` prints (`users.read`).
 *
 * Every write is audited (`actor_type = ADMIN`, reason from the token).
 */

async function emailLocale(userId: string): Promise<string | undefined> {
  const pref = await db.userPreference.findUnique({ where: { userId }, select: { uiLocale: true } });
  return pref?.uiLocale ?? undefined;
}

/** Ends every session of `userId` (signed out everywhere). Audited `ADMIN_REVOKE_SESSIONS`. */
export async function adminRevokeSessions(caller: AdminCaller, userId: string): Promise<{ revoked: number }> {
  const admin = requireAdminPermission(caller, "users.security");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw Errors.notFound("User");
  const revoked = await db.session.count({ where: { userId } });
  await revokeAllSessions(userId);
  await db.auditLog.create({ data: adminAuditData(admin, "ADMIN_REVOKE_SESSIONS", userId, { revoked }) });
  return { revoked };
}

/**
 * Sets `userId`'s username to `rawUsername`, validated like a person's own
 * choice (`validateUsernameFormat()`: format, reserved and blocked names) and
 * unique. The change counter is left as it is, so the person can still make
 * their own change. Audited `ADMIN_RENAME_USERNAME`; the person is emailed.
 */
export async function adminRenameUsername(
  caller: AdminCaller,
  userId: string,
  input: { username: string }
): Promise<{ previous: string | null; username: string }> {
  const admin = requireAdminPermission(caller, "users.profile");
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, username: true, deletedAt: true },
  });
  if (!user) throw Errors.notFound("User");
  if (user.deletedAt) throw Errors.conflict("This account is deleted", "account_deleted");

  const validation = validateUsernameFormat(input.username);
  if (!validation.valid) throw Errors.badRequest(validation.reason, "invalid_username");
  const username = validation.normalized;
  if (username === user.username) throw Errors.conflict("That is already the username", "same_username");

  const taken = await db.user.findUnique({ where: { username }, select: { id: true } });
  if (taken) throw Errors.conflict("Username is already taken.", "username_taken");

  try {
    await db.$transaction([
      db.user.update({
        where: { id: userId },
        data: { username, displayUsername: username, usernameChangedAt: new Date() },
      }),
      db.auditLog.create({
        data: adminAuditData(admin, "ADMIN_RENAME_USERNAME", userId, { previous: user.username, username }),
      }),
    ]);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw Errors.conflict("Username is already taken.", "username_taken");
    }
    throw err;
  }

  await refreshUserSessionCache(userId);
  await sendEmail(
    "username-changed",
    user.email,
    { previous: user.username, username },
    { locale: await emailLocale(userId) }
  ).catch((err) => log.warn({ err: errInfo(err) }, "[admin] username-changed email failed"));

  return { previous: user.username, username };
}

/**
 * Accounts (not deleted) whose username or display username is one of the
 * names reserved for group mentions (`RESERVED_FOR_GROUP_MENTIONS`). Ids,
 * usernames and the reserved word only.
 */
export async function listReservedUsernameConflicts(caller: AdminCaller): Promise<{
  checked: number;
  items: Array<{ id: string; username: string | null; reservedName: string; createdAt: string }>;
}> {
  requireAdminPermission(caller, "users.read");
  const names = [...RESERVED_FOR_GROUP_MENTIONS] as string[];
  const rows = await db.$queryRaw<
    Array<{ id: string; username: string | null; displayUsername: string | null; createdAt: Date }>
  >`
    SELECT id, username, display_username AS "displayUsername", "createdAt"
      FROM users
     WHERE deleted_at IS NULL
       AND (lower(username) = ANY(${names}) OR lower(display_username) = ANY(${names}))
     ORDER BY username
     LIMIT 500
  `;
  return {
    checked: names.length,
    items: rows.map((r) => {
      const reservedName = [r.username, r.displayUsername]
        .map((n) => n?.toLowerCase() ?? "")
        .find((n) => names.includes(n))!;
      return { id: r.id, username: r.username, reservedName, createdAt: r.createdAt.toISOString() };
    }),
  };
}
