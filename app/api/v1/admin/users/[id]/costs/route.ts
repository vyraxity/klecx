import { route } from "@/server/http/route";
import { adminDateRangeQuerySchema, adminUserCostsDto } from "@/lib/schemas/admin";
import { getAdminUserCosts } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: one person's daily AI costs, credits and value split by
 * kind and model, separating calls paid by them vs calls made in other people's
 * workspaces (counts and sums only, no workspace ids). Reads only daily tables.
 */
export const GET = route({
  admin: "costs.accounts",
  query: adminDateRangeQuerySchema,
  response: adminUserCostsDto,
  handler: ({ admin, params, query }) =>
    getAdminUserCosts(admin, String(params.id ?? ""), query),
});
