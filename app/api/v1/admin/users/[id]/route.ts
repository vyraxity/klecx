import { route } from "@/server/http/route";
import { adminUserDetailDto } from "@/lib/schemas/admin";
import { getAdminUser } from "@/server/services/admin-users";

/**
 * Backoffice Step 4.1: a person's account page (state, sign-in methods,
 * subscription, credits, counts, recent audit). Personal details only with
 * `users.pii`. No content, no workspace or project titles.
 */
export const GET = route({
  admin: "users.read",
  response: adminUserDetailDto,
  handler: ({ admin, params }) => getAdminUser(admin, String(params.id ?? "")),
});
