import "server-only";
import crypto from "node:crypto";
import { Prisma } from "@/server/db/generated/client";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { limit } from "@/server/http/rate-limit";
import { sendEmail } from "@/server/email/send";
import { isDisposableEmail } from "@/server/auth/disposable-email";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { revokeAllSessions } from "@/server/services/account-moderation";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import { SOCIAL_PROVIDERS, type SignInMethod } from "@/lib/schemas/account-security";

/**
 * Backoffice Step 4.3 — account access recovery (`ADMIN_CONSOLE.md` §15).
 * Support has verified the person (the backoffice shows the checklist and asks
 * for step-up); these functions then act for them. All need `users.security`,
 * refuse deleted accounts (restore first) and Klecx `ADMIN` accounts, write an
 * `audit_logs` row with the identity-check note, and email the person.
 *
 * - `adminChangeEmail()`: sets a new address, marked verified, signs the
 *   person out everywhere and emails the old and the new address.
 * - `adminRemoveSignInMethod()`: removes Google, GitHub or the password; the
 *   last way to sign in only when a set-password link goes out in the same call.
 * - `adminSendPasswordLink()`: Better Auth's own reset token, so the person
 *   sets the password on the usual `/auth/reset-password` page. For an account
 *   with no password yet, Better Auth creates the `credential` account when
 *   the link is used (checked in better-auth 1.7: `resetCredentialPassword()`).
 *
 * Audit rows hold no email address: they outlive account erasure.
 */

const RESET_IDENTIFIER_PREFIX = "reset-password:";
const RESET_CALLBACK_PATH = "/auth/reset-password";
const DEFAULT_RESET_SECONDS = 3600;

type Target = { id: string; email: string; role: string | null; deletedAt: Date | null };

async function loadTarget(admin: AdminActor, userId: string): Promise<Target> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true, deletedAt: true },
  });
  if (!user) throw Errors.notFound("User");
  if (user.id === admin.userId || user.role === "ADMIN") {
    throw Errors.forbidden("Admin accounts can't be changed here", "admin_target");
  }
  if (user.deletedAt) {
    throw Errors.conflict("This account is deleted; restore it first", "account_deleted");
  }
  // Ten recovery actions an hour per person: a mistake loop can't flood their inbox.
  await limit("admin:recovery", user.id);
  return user;
}

/** Sign-in button names (rule 6 allows OAuth provider names for sign-in). */
const OAUTH_PROVIDER_NAMES: Record<"google" | "github", string> = { google: "Google", github: "GitHub" };

const cleanNote = (note: string) => note.trim().slice(0, 500);
const now = () => new Date().toUTCString();

// ── Change the email ───────────────────────────────────────────────────────

export async function adminChangeEmail(
  caller: AdminCaller,
  userId: string,
  input: { newEmail: string; identityCheck: string }
): Promise<{ ok: true; revokedSessions: number }> {
  const admin = requireAdminPermission(caller, "users.security");
  const user = await loadTarget(admin, userId);
  const newEmail = input.newEmail.trim().toLowerCase();

  if (newEmail === user.email.toLowerCase()) {
    throw Errors.unprocessable("This is already the account's email address", "same_email");
  }
  if (isDisposableEmail(newEmail)) {
    throw Errors.unprocessable("Disposable email addresses can't be used", "DISPOSABLE_EMAIL");
  }
  const taken = await db.user.findFirst({
    where: { email: { equals: newEmail, mode: "insensitive" }, id: { not: user.id } },
    select: { id: true },
  });
  if (taken) throw Errors.conflict("Another account uses this email address", "email_in_use");

  const revokedSessions = await db.session.count({ where: { userId: user.id } });
  try {
    await db.$transaction([
      db.user.update({ where: { id: user.id }, data: { email: newEmail, emailVerified: true } }),
      db.auditLog.create({
        data: adminAuditData(admin, "ADMIN_CHANGE_EMAIL", user.id, {
          identityCheck: cleanNote(input.identityCheck),
          revokedSessions,
        }),
      }),
    ]);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw Errors.conflict("Another account uses this email address", "email_in_use");
    }
    throw err;
  }
  await revokeAllSessions(user.id);

  const time = now();
  await Promise.all([
    sendEmail("account-recovery", user.email, {
      kind: "emailChangedOld",
      time,
      newEmail: maskEmailForAdmin(newEmail),
    }).catch(() => undefined),
    sendEmail("account-recovery", newEmail, { kind: "emailChangedNew", time }).catch(() => undefined),
  ]);
  return { ok: true, revokedSessions };
}

// ── Send a set-password link ───────────────────────────────────────────────

/**
 * Creates a Better Auth reset token for `user` and emails the link. The token
 * is the same kind `/request-password-reset` creates (identifier
 * `reset-password:<token>`, value = user id, Better Auth's expiry), so
 * `POST /api/auth/reset-password` consumes it, checks the password (length,
 * breached list) and creates the password if the account has none.
 */
async function issuePasswordLink(user: Target): Promise<{ expiresAt: Date }> {
  const { auth } = await import("@/server/auth/auth");
  const ctx = await auth.$context;
  const configured = (ctx.options.emailAndPassword as { resetPasswordTokenExpiresIn?: number } | undefined)
    ?.resetPasswordTokenExpiresIn;
  const seconds = configured ?? DEFAULT_RESET_SECONDS;
  const expiresAt = new Date(Date.now() + seconds * 1000);
  const token = crypto.randomBytes(18).toString("base64url");
  const identifier = `${RESET_IDENTIFIER_PREFIX}${token}`;
  await ctx.internalAdapter.createVerificationValue({ identifier, value: user.id, expiresAt });
  const url = `${ctx.baseURL}/reset-password/${token}?callbackURL=${encodeURIComponent(RESET_CALLBACK_PATH)}`;
  const sent = await sendEmail("account-recovery", user.email, {
    kind: "passwordLink",
    time: now(),
    url,
    hours: Math.max(1, Math.round(seconds / 3600)),
  }).catch(() => ({ success: false }));
  if (!sent.success) {
    // A link nobody received must not stay usable; support can try again.
    await db.verification.deleteMany({ where: { identifier } });
    throw new ApiError(502, "email_failed", "The email with the link couldn't be sent; nothing was changed");
  }
  return { expiresAt };
}

async function hasPassword(userId: string): Promise<boolean> {
  const credential = await db.account.findFirst({
    where: { userId, providerId: "credential" },
    select: { password: true },
  });
  return Boolean(credential?.password);
}

export async function adminSendPasswordLink(
  caller: AdminCaller,
  userId: string
): Promise<{ ok: true; hadPassword: boolean; expiresAt: string }> {
  const admin = requireAdminPermission(caller, "users.security");
  const user = await loadTarget(admin, userId);
  const hadPassword = await hasPassword(user.id);
  const { expiresAt } = await issuePasswordLink(user);
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_SEND_PASSWORD_LINK", user.id, { hadPassword }),
  });
  return { ok: true, hadPassword, expiresAt: expiresAt.toISOString() };
}

// ── Remove a sign-in method ────────────────────────────────────────────────

export async function adminRemoveSignInMethod(
  caller: AdminCaller,
  userId: string,
  provider: SignInMethod,
  input: { identityCheck: string; sendPasswordLink?: boolean }
): Promise<{ ok: true; provider: SignInMethod; passwordLinkSent: boolean; revokedSessions: number }> {
  const admin = requireAdminPermission(caller, "users.security");
  const user = await loadTarget(admin, userId);

  const accounts = await db.account.findMany({
    where: { userId: user.id },
    select: { providerId: true, password: true },
  });
  const isMethod = (a: { providerId: string; password: string | null }) =>
    a.providerId === "credential"
      ? Boolean(a.password)
      : (SOCIAL_PROVIDERS as readonly string[]).includes(a.providerId);
  if (!accounts.some((a) => a.providerId === provider)) throw Errors.notFound("Sign-in method");

  const remaining = accounts.filter((a) => a.providerId !== provider && isMethod(a));
  const sendLink = Boolean(input.sendPasswordLink);
  if (remaining.length === 0 && !sendLink) {
    throw Errors.conflict(
      "This is the only way to sign in; send a set-password link in the same call",
      "last_sign_in_method"
    );
  }

  // The link goes out first: if its email fails, nothing is removed.
  if (sendLink) await issuePasswordLink(user);

  const revokedSessions = await db.session.count({ where: { userId: user.id } });
  await db.$transaction([
    db.account.deleteMany({ where: { userId: user.id, providerId: provider } }),
    db.auditLog.create({
      data: adminAuditData(admin, "ADMIN_REMOVE_SIGN_IN_METHOD", user.id, {
        provider,
        identityCheck: cleanNote(input.identityCheck),
        passwordLinkSent: sendLink,
        revokedSessions,
      }),
    }),
  ]);
  // A session may have come from the method that was removed (a lost or taken-over account).
  await revokeAllSessions(user.id);

  await sendEmail(
    "account-recovery",
    user.email,
    provider === "credential"
      ? { kind: "passwordRemoved", time: now() }
      : { kind: "methodRemoved", time: now(), providerName: OAUTH_PROVIDER_NAMES[provider] }
  ).catch(() => undefined);
  return { ok: true, provider, passwordLinkSent: sendLink, revokedSessions };
}
