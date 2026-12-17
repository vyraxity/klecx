import { route } from "@/server/http/route";
import { adminCreditHistoryDto, adminCreditHistoryQuerySchema } from "@/lib/schemas/admin";
import { listAdminCreditHistory } from "@/server/services/admin-credits";

/**
 * Backoffice Step 5.2: the person's credit history (`ADMIN_CONSOLE.md` §16),
 * newest first, without workspace titles or names. `limit` up to 5,000 lets the
 * backoffice build a CSV from one call.
 */
export const GET = route({
  admin: "credits.read",
  query: adminCreditHistoryQuerySchema,
  response: adminCreditHistoryDto,
  handler: ({ admin, params, query }) => listAdminCreditHistory(admin, String(params.id ?? ""), query),
});
