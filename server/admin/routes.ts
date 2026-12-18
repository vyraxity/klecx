import type { AdminPermission } from "@/lib/admin/permissions";

/**
 * Backoffice Step 2.1 — every admin route, with the permission it needs.
 * `GET /api/v1/admin/meta` returns this list (the backoffice's contract test
 * reads it); `__tests__/step-bo-2-1-admin-api-auth.test.ts` fails when a
 * route file under `app/api/v1/admin` and this list disagree.
 * `permission: null` = any valid backoffice token.
 */
export type AdminRouteEntry = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The URL pattern; `:name` for a `[name]` folder. */
  path: string;
  permission: AdminPermission | null;
};

export const ADMIN_ROUTES: readonly AdminRouteEntry[] = [
  { method: "GET", path: "/api/v1/admin/meta", permission: null },
  // Backoffice Step 4.1. `users/search` before `users/:id`: a matcher that takes
  // the first pattern that fits must not read "search" as an id.
  { method: "GET", path: "/api/v1/admin/users/search", permission: "users.read" },
  // Backoffice Step 4.2 (before `users/:id` for the same reason).
  { method: "GET", path: "/api/v1/admin/users/reserved-username-conflicts", permission: "users.read" },
  // Backoffice Step 4.4 (before `users/:id` for the same reason).
  { method: "GET", path: "/api/v1/admin/users/purged", permission: "users.read" },
  { method: "GET", path: "/api/v1/admin/users/:id", permission: "users.read" },
  { method: "GET", path: "/api/v1/admin/users/:id/audit", permission: "users.read" },
  { method: "GET", path: "/api/v1/admin/users/:id/sign-in-ips", permission: "users.ip.request" },
  { method: "POST", path: "/api/v1/admin/users/:id/suspend", permission: "users.moderate" },
  { method: "POST", path: "/api/v1/admin/users/:id/unsuspend", permission: "users.moderate" },
  { method: "POST", path: "/api/v1/admin/users/:id/freeze-credits", permission: "users.moderate" },
  { method: "POST", path: "/api/v1/admin/users/:id/unfreeze-credits", permission: "users.moderate" },
  { method: "POST", path: "/api/v1/admin/users/:id/reset-two-factor", permission: "users.security" },
  { method: "POST", path: "/api/v1/admin/users/:id/purge-deleted", permission: "users.erase" },
  { method: "POST", path: "/api/v1/admin/users/:id/reset-username-limit", permission: "users.profile" },
  // Backoffice Step 4.2.
  { method: "POST", path: "/api/v1/admin/users/:id/revoke-sessions", permission: "users.security" },
  { method: "POST", path: "/api/v1/admin/users/:id/rename-username", permission: "users.profile" },
  // Backoffice Step 4.4.
  { method: "GET", path: "/api/v1/admin/deletions", permission: "users.deletion" },
  { method: "POST", path: "/api/v1/admin/users/:id/restore", permission: "users.deletion" },
  { method: "GET", path: "/api/v1/admin/users/:id/exports", permission: "exports.manage" },
  { method: "POST", path: "/api/v1/admin/users/:id/exports/allow-extra", permission: "exports.manage" },
  { method: "POST", path: "/api/v1/admin/exports/:id/rerun", permission: "exports.manage" },
  // Backoffice Step 4.3: account access recovery.
  { method: "POST", path: "/api/v1/admin/users/:id/change-email", permission: "users.security" },
  { method: "POST", path: "/api/v1/admin/users/:id/send-password-link", permission: "users.security" },
  { method: "DELETE", path: "/api/v1/admin/users/:id/sign-in-methods/:provider", permission: "users.security" },
  // Backoffice Step 4.5: support tickets.
  { method: "GET", path: "/api/v1/admin/support-tickets", permission: "support.read" },
  { method: "GET", path: "/api/v1/admin/support-tickets/:id", permission: "support.read" },
  { method: "PATCH", path: "/api/v1/admin/support-tickets/:id", permission: "support.manage" },
  // Backoffice Step 4.7: blocked sign-up email domains.
  { method: "GET", path: "/api/v1/admin/blocked-domains", permission: "signups.manage" },
  { method: "POST", path: "/api/v1/admin/blocked-domains", permission: "signups.manage" },
  { method: "DELETE", path: "/api/v1/admin/blocked-domains", permission: "signups.manage" },
  // Backoffice Step 4.6: collaborator-limit grace periods.
  { method: "GET", path: "/api/v1/admin/member-limit-graces", permission: "users.read" },
  { method: "POST", path: "/api/v1/admin/users/:id/member-limit-grace/extend", permission: "collaborators.manage" },
  { method: "POST", path: "/api/v1/admin/users/:id/member-limit-grace/restore", permission: "collaborators.manage" },
  // Backoffice Step 5.1: subscriptions and their actions.
  { method: "GET", path: "/api/v1/admin/users/:id/subscription", permission: "billing.read" },
  { method: "GET", path: "/api/v1/admin/subscriptions", permission: "billing.read" },
  { method: "POST", path: "/api/v1/admin/subscriptions/:id/cancel", permission: "billing.manage" },
  { method: "POST", path: "/api/v1/admin/subscriptions/:id/change-plan", permission: "billing.manage" },
  { method: "POST", path: "/api/v1/admin/subscriptions/:id/clear-dispute", permission: "billing.manage" },
  // Backoffice Step 5.4: dispute evidence pack.
  { method: "GET", path: "/api/v1/admin/subscriptions/:id/dispute-evidence", permission: "billing.read" },
  // Backoffice Step 5.5: subscriptions out of step with the billing provider.
  { method: "GET", path: "/api/v1/admin/billing-drifts", permission: "billing.read" },
  { method: "POST", path: "/api/v1/admin/billing-drifts/:id/resync", permission: "billing.manage" },
  { method: "POST", path: "/api/v1/admin/billing-drifts/:id/dismiss", permission: "billing.manage" },
  { method: "POST", path: "/api/v1/admin/refund-approvals", permission: "billing.manage" },
  // Backoffice Step 5.3: billing events inbox, re-run, checkout troubleshooting.
  { method: "GET", path: "/api/v1/admin/billing-events", permission: "billing.read" },
  { method: "GET", path: "/api/v1/admin/billing-events/:id", permission: "billing.read" },
  { method: "POST", path: "/api/v1/admin/billing-events/:id/rerun", permission: "billing.manage" },
  { method: "GET", path: "/api/v1/admin/users/:id/checkouts", permission: "billing.read" },
  { method: "GET", path: "/api/v1/admin/features", permission: "features.read" },
  { method: "GET", path: "/api/v1/admin/features/history", permission: "features.read" },
  // Backoffice Step 6.4: background jobs.
  { method: "GET", path: "/api/v1/admin/jobs", permission: "jobs.read" },
  { method: "GET", path: "/api/v1/admin/jobs/:job/runs", permission: "jobs.read" },
  { method: "POST", path: "/api/v1/admin/jobs/:job/run", permission: "jobs.run" },
  { method: "PUT", path: "/api/v1/admin/features/:key", permission: "features.manage" },
  { method: "GET", path: "/api/v1/admin/alerts", permission: "alerts.read" },
  { method: "POST", path: "/api/v1/admin/alerts/run", permission: "alerts.manage" },
  // Backoffice Step 6.3: acknowledge and snooze.
  { method: "POST", path: "/api/v1/admin/alerts/:id/acknowledge", permission: "alerts.manage" },
  { method: "POST", path: "/api/v1/admin/alerts/:id/snooze", permission: "alerts.manage" },
  { method: "GET", path: "/api/v1/admin/metrics", permission: "metrics.read" },
  // Backoffice Step 6.2: per-person plan-limit hits.
  { method: "GET", path: "/api/v1/admin/limit-hits", permission: "metrics.read" },
  { method: "POST", path: "/api/v1/admin/monitoring/test-error", permission: "alerts.manage" },
  // Backoffice Step 3.5: editable monitoring alert thresholds and AI monthly budget.
  { method: "GET", path: "/api/v1/admin/monitoring/thresholds", permission: "alerts.read" },
  { method: "PUT", path: "/api/v1/admin/monitoring/thresholds", permission: "alerts.manage" },
  { method: "GET", path: "/api/v1/admin/costs/budget", permission: "costs.read" },
  { method: "PUT", path: "/api/v1/admin/costs/budget", permission: "costs.manage" },
  { method: "GET", path: "/api/v1/admin/costs/summary", permission: "costs.read" },
  { method: "GET", path: "/api/v1/admin/costs/timeseries", permission: "costs.read" },
  { method: "GET", path: "/api/v1/admin/costs/breakdown", permission: "costs.read" },
  { method: "GET", path: "/api/v1/admin/costs/unit-economics", permission: "costs.read" },
  { method: "GET", path: "/api/v1/admin/costs/top-accounts", permission: "costs.accounts" },
  { method: "GET", path: "/api/v1/admin/users/:id/costs", permission: "costs.accounts" },
  // Backoffice Step 5.2: credits, history, usage and adjustments.
  { method: "GET", path: "/api/v1/admin/users/:id/credits", permission: "credits.read" },
  { method: "POST", path: "/api/v1/admin/users/:id/credits/adjust", permission: "credits.adjust" },
  { method: "GET", path: "/api/v1/admin/users/:id/credit-history", permission: "credits.read" },
  { method: "GET", path: "/api/v1/admin/users/:id/usage/summary", permission: "credits.read" },
  { method: "GET", path: "/api/v1/admin/users/:id/usage/timeseries", permission: "credits.read" },
  { method: "GET", path: "/api/v1/admin/users/:id/usage/by-member", permission: "credits.read" },
  { method: "GET", path: "/api/v1/admin/usage/snapshot", permission: "costs.read" },
  // Backoffice Step 6.5: read-aloud audio cache.
  { method: "GET", path: "/api/v1/admin/speech-cache", permission: "speech.manage" },
  { method: "DELETE", path: "/api/v1/admin/speech-cache/:key", permission: "speech.manage" },
];
