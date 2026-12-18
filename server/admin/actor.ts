import "server-only";
import type { Prisma } from "@/server/db/generated/client";
import { env } from "@/server/env";
import { Errors } from "@/server/http/errors";
import type { Actor } from "@/server/auth/session";
import { ADMIN_PERMISSIONS, type AdminPermission } from "@/lib/admin/permissions";

/**
 * Who is calling an admin route (Backoffice Step 2.1).
 *
 * - `token`: a backoffice staff member, from a verified `Authorization:
 *   Backoffice <jwt>` (`server/http/admin-token.ts`). Their permissions are the
 *   ones the backoffice signed for this request.
 * - `dev-cookie`: a Klecx account with `User.role = ADMIN`, signed in with the
 *   normal session cookie. Only outside production (`NODE_ENV !== "production"`),
 *   for local use until Backoffice Step 7.2 removes it; it holds every permission.
 */
export type AdminActor = {
  kind: "admin";
  source: "token" | "dev-cookie";
  /** The backoffice admin id (`sub`); null on the dev-cookie path. */
  adminId: string | null;
  email: string;
  perms: ReadonlySet<string>;
  /** The backoffice request id (`rid`), to follow one action across both apps' logs. */
  requestId: string | null;
  reason?: string;
  idempotencyKey?: string;
  /**
   * Backoffice Step 4.1: an approved, unexpired IP reveal (claims `ipSubject`
   * and `approvalId`). Only `GET /api/v1/admin/users/:id/sign-in-ips` reads it,
   * for that person only. Never set on the dev-cookie path.
   */
  ipReveal?: { subject: string; approvalId: string };
  /**
   * Backoffice Step 5.2 (claim `credits`): the admin's credit-adjustment limits
   * (per adjustment and per UTC day; null = none without approval) and, for an
   * adjustment a second staff member approved, the approval id and the exact
   * approved delta. Only `POST /users/:id/credits/adjust` reads it. Absent on
   * the dev-cookie path (`DEV_COOKIE_CREDIT_LIMIT` applies there).
   */
  creditAdjust?: {
    limit: number | null;
    dailyLimit: number | null;
    approval?: { id: string; delta: number };
  };
  /** The Klecx account behind a dev-cookie admin (never set for a token). */
  userId?: string;
  /**
   * Backoffice Step 7.1: set by `markAdminWriteUnchanged()` when a write
   * changed nothing (e.g. the same ticket status again), so it needs no audit row.
   */
  writeUnchanged?: boolean;
};

/** Backoffice Step 7.1: this admin write changed nothing, so it writes no audit row. */
export function markAdminWriteUnchanged(admin: AdminActor): void {
  admin.writeUnchanged = true;
}

/** What admin services accept: a verified admin, or (outside production) a Klecx `ADMIN` account. */
export type AdminCaller = AdminActor | Actor;

export function isAdminActor(caller: AdminCaller): caller is AdminActor {
  return (caller as AdminActor).kind === "admin";
}

/** The dev-cookie admin for a signed-in Klecx account with `role = ADMIN`, else null. */
export function devCookieAdmin(actor: Actor | null): AdminActor | null {
  if (!actor || actor.role !== "ADMIN") return null;
  if (env.NODE_ENV === "production") return null;
  return {
    kind: "admin",
    source: "dev-cookie",
    adminId: null,
    email: actor.email,
    perms: new Set(ADMIN_PERMISSIONS),
    requestId: null,
    userId: actor.userId,
  };
}

/**
 * The admin behind `caller`, or 403 when it isn't one or lacks `permission`.
 * Services call it so they stay safe whichever way they are reached.
 */
export function requireAdminPermission(caller: AdminCaller, permission: AdminPermission): AdminActor {
  const admin = isAdminActor(caller) ? caller : devCookieAdmin(caller);
  if (!admin) throw Errors.forbidden("Admin role required");
  if (!admin.perms.has(permission)) {
    throw Errors.forbidden(`Missing admin permission ${permission}`, "admin_permission_missing");
  }
  return admin;
}

/**
 * The `audit_logs` row for an admin action: `actor_type = ADMIN`, the admin's
 * id and email, the person acted on in `target_id`, and the backoffice request
 * id, reason and idempotency key in the metadata. `user_id` is the Klecx
 * account only on the dev-cookie path (null for backoffice staff).
 */
export function adminAuditData(
  admin: AdminActor,
  action: string,
  targetId: string | null,
  metadata?: Record<string, unknown>
): Prisma.AuditLogUncheckedCreateInput {
  const meta: Record<string, unknown> = { ...(metadata ?? {}) };
  if (admin.requestId) meta.backofficeRequestId = admin.requestId;
  if (admin.reason && meta.reason === undefined) meta.reason = admin.reason;
  if (admin.idempotencyKey) meta.idempotencyKey = admin.idempotencyKey;
  return {
    actorType: "ADMIN",
    userId: admin.userId ?? null,
    adminId: admin.adminId,
    adminEmail: admin.email,
    action,
    targetId,
    ...(Object.keys(meta).length > 0 ? { metadata: meta as Prisma.InputJsonValue } : {}),
  };
}
