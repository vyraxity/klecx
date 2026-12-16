import { route } from "@/server/http/route";
import { adminPurgedUsersDto, adminPurgedUsersQuerySchema } from "@/lib/schemas/admin";
import { listPurgedUsers } from "@/server/services/admin-deletions";

/** Backoffice Step 4.4: ids of accounts erased since `since` (the backoffice deletes its notes about them). */
export const GET = route({
  admin: "users.read",
  query: adminPurgedUsersQuerySchema,
  response: adminPurgedUsersDto,
  handler: ({ admin, query }) => listPurgedUsers(admin, query),
});
