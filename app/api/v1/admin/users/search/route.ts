import { route } from "@/server/http/route";
import { adminUserSearchDto, adminUserSearchQuerySchema } from "@/lib/schemas/admin";
import { searchUsers } from "@/server/services/admin-users";

/**
 * Backoffice Step 4.1: find a person by exact id, email, username, Creem
 * customer or subscription id; by email prefix (≥ 3 characters) only with
 * `users.pii`. At most 20 results; emails masked without `users.pii`.
 */
export const GET = route({
  admin: "users.read",
  query: adminUserSearchQuerySchema,
  response: adminUserSearchDto,
  handler: ({ admin, query }) => searchUsers(admin, query.q),
});
