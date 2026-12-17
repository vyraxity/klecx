import { route } from "@/server/http/route";
import { adminUsageTimeseriesDto, adminUsageTimeseriesQuerySchema } from "@/lib/schemas/admin";
import { getAdminUsageTimeseries } from "@/server/services/admin-credits";

/** Backoffice Step 5.2: the person's credits and AI calls per UTC day (default the last 30, ≤ 366). */
export const GET = route({
  admin: "credits.read",
  query: adminUsageTimeseriesQuerySchema,
  response: adminUsageTimeseriesDto,
  handler: ({ admin, params, query }) => getAdminUsageTimeseries(admin, String(params.id ?? ""), query),
});
