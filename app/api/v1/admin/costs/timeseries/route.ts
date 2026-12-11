import { route } from "@/server/http/route";
import { adminCostTimeseriesDto, adminCostTimeseriesQuerySchema } from "@/lib/schemas/admin";
import { getAdminCostTimeseries } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: per-day AI cost and revenue time series across
 * `[from, to]` (UTC days, inclusive, ≤ 366), optionally grouped by `kind`,
 * `model`, or `plan`. Reads only daily rollup tables.
 */
export const GET = route({
  admin: "costs.read",
  query: adminCostTimeseriesQuerySchema,
  response: adminCostTimeseriesDto,
  handler: ({ admin, query }) =>
    getAdminCostTimeseries(admin, query, query.groupBy ?? "none"),
});
