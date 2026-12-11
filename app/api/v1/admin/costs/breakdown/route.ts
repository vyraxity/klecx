import { route } from "@/server/http/route";
import { adminCostBreakdownDto, adminCostBreakdownQuerySchema } from "@/lib/schemas/admin";
import { getAdminCostBreakdown } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: AI cost breakdown grouped by `kind`, `model`, or `plan`
 * across `[from, to]` (UTC days, inclusive, ≤ 366), with per-call and per-1k
 * output token averages and margin %. Reads only `cost_daily`.
 */
export const GET = route({
  admin: "costs.read",
  query: adminCostBreakdownQuerySchema,
  response: adminCostBreakdownDto,
  handler: ({ admin, query }) =>
    getAdminCostBreakdown(admin, query, query.by ?? "kind"),
});
