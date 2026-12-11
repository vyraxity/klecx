import { route } from "@/server/http/route";
import { adminCostSummaryDto, adminDateRangeQuerySchema } from "@/lib/schemas/admin";
import { getAdminCostSummary } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: daily cost & revenue totals for `[from, to]` (UTC days,
 * inclusive, ≤ 366) plus the immediately preceding period and search free-tier
 * progress. Reads only daily rollup tables.
 */
export const GET = route({
  admin: "costs.read",
  query: adminDateRangeQuerySchema,
  response: adminCostSummaryDto,
  handler: ({ admin, query }) => getAdminCostSummary(admin, query),
});
