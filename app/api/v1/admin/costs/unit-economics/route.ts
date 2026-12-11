import { route } from "@/server/http/route";
import { adminCostUnitEconomicsDto, adminDateRangeQuerySchema } from "@/lib/schemas/admin";
import { getAdminCostUnitEconomics } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: per-plan and per-interval unit economics across
 * `[from, to]` (UTC days, inclusive, ≤ 366). Reads only daily rollup tables.
 */
export const GET = route({
  admin: "costs.read",
  query: adminDateRangeQuerySchema,
  response: adminCostUnitEconomicsDto,
  handler: ({ admin, query }) => getAdminCostUnitEconomics(admin, query),
});
