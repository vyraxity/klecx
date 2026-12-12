import { route } from "@/server/http/route";
import { adminRevokeSessionsDto } from "@/lib/schemas/admin";
import { adminRevokeSessions } from "@/server/services/admin-account-actions";

/** Backoffice Step 4.2: end every session of a person (signed out everywhere). */
export const POST = route({
  admin: "users.security",
  response: adminRevokeSessionsDto,
  handler: ({ admin, params }) => adminRevokeSessions(admin, params.id as string),
});
