import { route } from "@/server/http/route";
import { adminTopAccountsDto, adminCostTopAccountsQuerySchema } from "@/lib/schemas/admin";
import { getAdminTopAccounts } from "@/server/services/admin-costs";

/**
 * Backoffice Step 3.2: top accounts by AI provider cost in `[from, to]`
 * (UTC days, inclusive, ≤ 366). Requires `costs.accounts`; returns `email`
 * only when the admin token also holds `users.pii`. Reads only daily tables.
 */
export const GET = route({
  admin: "costs.accounts",
  query: adminCostTopAccountsQuerySchema,
  response: adminTopAccountsDto,
  handler: ({ admin, query }) =>
    getAdminTopAccounts(admin, query, query.limit ?? 50),
});
