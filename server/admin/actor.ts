import "server-only";
import type { Prisma } from "@/server/db/generated/client";
import { Errors } from "@/server/http/errors";
import type { AdminPermission } from "@/lib/admin/permissions";

/**
 * Who is calling an admin route (Backoffice Step 2.1): a backoffice staff
 * member, from a verified `Authorization: Backoffice <jwt>`
 * (`server/http/admin-token.ts`). Their permissions are the ones the backoffice
 * signed for this request. Backoffice Step 7.2 removed the old cookie path (a
 * signed-in Klecx account with `User.role = ADMIN`): a token is the only way in,
 * in every environment.
 */
export type AdminActor = {
  kind: "admin";
  source: "token";
  /** The backoffice admin id (`sub`). */
  adminId: string;
  email: string;
  perms: ReadonlySet<string>;
  /** The backoffice request id (`rid`), to follow one action across both apps' logs. */
  requestId: string | null;
  reason?: string;
  idempotencyKey?: string;
  /**
   * Backoffice Step 4.1: an approved, unexpired IP reveal (claims `ipSubject`
   * and `approvalId`). Only `GET /api/v1/admin/users/:id/sign-in-ips` reads it,
   * for that person only.
   */
  ipReveal?: { subject: string; approvalId: string };
  /**
   * Backoffice Step 5.2 (claim `credits`): the admin's credit-adjustment limits
   * (per adjustment and per UTC day; null = none without approval) and, for an
   * adjustment a second staff member approved, the approval id and the exact
   * approved delta. Only `POST /users/:id/credits/adjust` reads it.
   */
  creditAdjust?: {
    limit: number | null;
    dailyLimit: number | null;
    approval?: { id: string; delta: number };
  };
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

/**
 * What admin services accept. Kept as its own name so services read the same
 * as before Backoffice Step 7.2; it is only ever a verified backoffice admin.
 */
export type AdminCaller = AdminActor;

/**
 * The admin behind `caller`, or 403 when it isn't one or lacks `permission`.
 * Services call it so they stay safe whichever way they are reached.
 */
export function requireAdminPermission(caller: AdminCaller, permission: AdminPermission): AdminActor {
  // Plain objects reach services from tests and scripts too: check the shape at runtime.
  const admin: AdminActor | null = caller && (caller as { kind?: unknown }).kind === "admin" ? caller : null;
  if (!admin) throw Errors.forbidden("Admin role required");
  if (!admin.perms.has(permission)) {
    throw Errors.forbidden(`Missing admin permission ${permission}`, "admin_permission_missing");
  }
  return admin;
}

/**
 * The `audit_logs` row for an admin action: `actor_type = ADMIN`, the admin's
 * id and email, the person acted on in `target_id`, and the backoffice request
 * id, reason and idempotency key in the metadata. `user_id` stays null
 * (backoffice staff have no Klecx account).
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
    userId: null,
    adminId: admin.adminId,
    adminEmail: admin.email,
    action,
    targetId,
    ...(Object.keys(meta).length > 0 ? { metadata: meta as Prisma.InputJsonValue } : {}),
  };
}
