import { route } from "@/server/http/route";
import { adminUsageByMemberDto, adminUsagePeriodQuerySchema } from "@/lib/schemas/admin";
import { getAdminUsageByMember } from "@/server/services/admin-credits";

/** Backoffice Step 5.2: who spent this person's credits in a period (names only with `users.pii`). */
export const GET = route({
  admin: "credits.read",
  query: adminUsagePeriodQuerySchema,
  response: adminUsageByMemberDto,
  handler: ({ admin, params, query }) => getAdminUsageByMember(admin, String(params.id ?? ""), query.period),
});
