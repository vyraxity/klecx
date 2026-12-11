import { route } from "@/server/http/route";
import { adminDateRangeQuerySchema, adminUsageSnapshotDto } from "@/lib/schemas/admin";
import { getAdminUsageSnapshot } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: daily non-AI usage snapshot across `[from, to]` (UTC
 * days, inclusive, ≤ 366): stored bytes per kind, read-aloud cache totals,
 * emails sent, active accounts and paying accounts per plan.
 */
export const GET = route({
  admin: "costs.read",
  query: adminDateRangeQuerySchema,
  response: adminUsageSnapshotDto,
  handler: ({ admin, query }) => getAdminUsageSnapshot(admin, query),
});
