import { route } from "@/server/http/route";
import { adminUserCreditsDto } from "@/lib/schemas/admin";
import { getAdminUserCredits } from "@/server/services/admin-credits";

/**
 * Backoffice Step 5.2: "why do I have N credits?" (`ADMIN_CONSOLE.md` §7):
 * balance, frozen state, the current allowance, the next grant explained
 * (previewed, nothing is granted) and the last grants, expiries, refunds and
 * adjustments.
 */
export const GET = route({
  admin: "credits.read",
  response: adminUserCreditsDto,
  handler: ({ admin, params }) => getAdminUserCredits(admin, String(params.id ?? "")),
});
