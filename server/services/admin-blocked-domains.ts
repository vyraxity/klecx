import "server-only";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import {
  DISPOSABLE_EMAIL_DOMAINS,
  invalidateBlockedDomainsCache,
  normalizeBlockedDomain,
} from "@/server/auth/disposable-email";

/**
 * Backoffice Step 4.7 (`ADMIN_CONSOLE.md` §10): manage the runtime list of
 * blocked sign-up email domains (`blocked_email_domains`). All routes require
 * `signups.manage`; writes are audited in `audit_logs` and immediately
 * invalidate this instance's 60 s cache.
 */

export interface AdminBlockedDomainItem {
  domain: string;
  reason: string;
  addedByAdminId: string | null;
  createdAt: string;
}

export interface AdminBlockedDomainList {
  items: AdminBlockedDomainItem[];
  builtIn: string[];
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

/** Admins: list all admin-blocked domains (live DB read, no cache) plus the built-in list. */
export async function listBlockedDomains(caller: AdminCaller): Promise<AdminBlockedDomainList> {
  requireAdminPermission(caller, "signups.manage");
  const rows = await db.blockedEmailDomain.findMany({
    orderBy: [{ createdAt: "desc" }, { domain: "asc" }],
  });
  return {
    items: rows.map(toItem),
    builtIn: Array.from(DISPOSABLE_EMAIL_DOMAINS).sort(),
  };
}

/** Admins: add a domain to `blocked_email_domains`, audited `ADMIN_ADD_BLOCKED_DOMAIN`. */
export async function addBlockedDomain(
  caller: AdminCaller,
  input: { domain: string; reason: string }
): Promise<AdminBlockedDomainItem> {
  const admin = requireAdminPermission(caller, "signups.manage");
  const domain = normalizeBlockedDomain(input.domain);
  if (!domain) {
    throw Errors.badRequest("Enter a valid domain name (for example example.com)", "invalid_domain");
  }
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw Errors.badRequest("Reason must be between 3 and 500 characters", "invalid_reason");
  }
  // A parent domain already blocks this one and its subdomains (review fix).
  const parents = parentDomains(domain);
  const builtInParent = parents.find((d) => DISPOSABLE_EMAIL_DOMAINS.has(d));
  if (builtInParent) {
    throw Errors.conflict(
      `This domain is already blocked by the built-in list (${builtInParent})`,
      "domain_already_built_in"
    );
  }

  // A retry with the same idempotency key answers the first result (review fix).
  const replay = await earlierAction(admin, "ADMIN_ADD_BLOCKED_DOMAIN", domain);
  if (replay) {
    const row = await db.blockedEmailDomain.findUnique({ where: { domain } });
    if (row) return toItem(row);
  }

  const parentRow = await db.blockedEmailDomain.findFirst({
    where: { domain: { in: parents.filter((d) => d !== domain) } },
    select: { domain: true },
  });
  if (parentRow) {
    throw Errors.conflict(`This domain is already blocked (${parentRow.domain})`, "domain_already_blocked");
  }

  try {
    const [created] = await db.$transaction(
      [
        db.blockedEmailDomain.create({
          data: {
            domain,
            reason,
            addedByAdminId: admin.adminId,
          },
        }),
        db.auditLog.create({
          data: adminAuditData(admin, "ADMIN_ADD_BLOCKED_DOMAIN", domain, { domain, reason }),
        }),
      ],
      TX_OPTIONS
    );
    invalidateBlockedDomainsCache();
    return toItem(created);
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") {
      throw Errors.conflict("This domain is already blocked", "domain_already_blocked");
    }
    throw err;
  }
}

/** Admins: remove a domain from `blocked_email_domains`, audited `ADMIN_REMOVE_BLOCKED_DOMAIN`. */
export async function removeBlockedDomain(
  caller: AdminCaller,
  input: { domain: string }
): Promise<{ ok: true; domain: string }> {
  const admin = requireAdminPermission(caller, "signups.manage");
  const domain = normalizeBlockedDomain(input.domain);
  if (!domain) {
    throw Errors.badRequest("Enter a valid domain name", "invalid_domain");
  }
  const existing = await db.blockedEmailDomain.findUnique({
    where: { domain },
    select: { id: true, domain: true },
  });
  if (!existing) {
    // A retry with the same idempotency key answers the first result (review fix).
    if (await earlierAction(admin, "ADMIN_REMOVE_BLOCKED_DOMAIN", domain)) return { ok: true, domain };
    if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) {
      throw Errors.conflict("Built-in blocked domains can't be removed here", "domain_built_in");
    }
    throw new ApiError(404, "domain_not_found", "This domain isn't on the blocked list");
  }

  await db.$transaction(
    [
      db.blockedEmailDomain.delete({ where: { domain } }),
      db.auditLog.create({
        data: adminAuditData(admin, "ADMIN_REMOVE_BLOCKED_DOMAIN", domain, { domain }),
      }),
    ],
    TX_OPTIONS
  );
  invalidateBlockedDomainsCache();
  return { ok: true, domain };
}

function toItem(row: { domain: string; reason: string; addedByAdminId: string | null; createdAt: Date }): AdminBlockedDomainItem {
  return {
    domain: row.domain,
    reason: row.reason,
    addedByAdminId: row.addedByAdminId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** `a.b.example.com` → `["a.b.example.com", "b.example.com", "example.com"]`. */
function parentDomains(domain: string): string[] {
  const parts = domain.split(".");
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) out.push(parts.slice(i).join("."));
  return out;
}

/** Whether this admin already did `action` on `domain` with the request's idempotency key. */
async function earlierAction(admin: AdminActor, action: string, domain: string): Promise<boolean> {
  if (!admin.idempotencyKey) return false;
  const row = await db.auditLog.findFirst({
    where: {
      action,
      targetId: domain,
      adminId: admin.adminId,
      metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey },
    },
    select: { id: true },
  });
  return row !== null;
}
