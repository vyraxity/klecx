import { route } from "@/server/http/route";
import { adminUsageSummaryDto, adminUsagePeriodQuerySchema } from "@/lib/schemas/admin";
import { getAdminUsageSummary } from "@/server/services/admin-credits";

/** Backoffice Step 5.2: the person's Settings → Usage summary for a credit period (read-only). */
export const GET = route({
  admin: "credits.read",
  query: adminUsagePeriodQuerySchema,
  response: adminUsageSummaryDto,
  handler: ({ admin, params, query }) => getAdminUsageSummary(admin, String(params.id ?? ""), query.period),
});
