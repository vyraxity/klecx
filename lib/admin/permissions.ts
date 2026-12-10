/**
 * Backoffice admin permissions (Backoffice guide A3). The same strings are the
 * catalog in `vyraxity/klecx-backoffice` (`lib/permissions/catalog.ts`); its
 * contract test fails if a Klecx admin route names one the catalog doesn't
 * have. Add a permission there first, then here.
 */
export const ADMIN_PERMISSIONS = [
  "admins.read",
  "admins.manage",
  "ownership.transfer",
  "approvals.decide",
  "users.read",
  "users.pii",
  "users.ip.request",
  "users.moderate",
  "users.security",
  "users.profile",
  "users.deletion",
  "users.erase",
  "exports.manage",
  "support.read",
  "support.manage",
  "collaborators.manage",
  "signups.manage",
  "billing.read",
  "billing.manage",
  "credits.read",
  "credits.adjust",
  "costs.read",
  "costs.accounts",
  "costs.manage",
  "metrics.read",
  "alerts.read",
  "alerts.manage",
  "features.read",
  "features.manage",
  "jobs.read",
  "jobs.run",
  "speech.manage",
  "settings.manage",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export function isAdminPermission(value: string): value is AdminPermission {
  return (ADMIN_PERMISSIONS as readonly string[]).includes(value);
}
