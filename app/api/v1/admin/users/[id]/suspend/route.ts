import { route } from "@/server/http/route";
import { adminSuspendDto, suspendUserSchema } from "@/lib/schemas/admin";
import { suspendUser } from "@/server/services/account-moderation";

/** Step 8.6: suspend an account — sign-in refused, sessions revoked, optionally credits frozen. */
export const POST = route({
  admin: "users.moderate",
  body: suspendUserSchema,
  response: adminSuspendDto,
  handler: ({ admin, body, params }) => suspendUser(admin, params.id as string, body),
});
