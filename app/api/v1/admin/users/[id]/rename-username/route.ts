import { route } from "@/server/http/route";
import { adminRenameUsernameDto, adminRenameUsernameSchema } from "@/lib/schemas/admin";
import { adminRenameUsername } from "@/server/services/admin-account-actions";

/** Backoffice Step 4.2: give a person another username (doesn't use up their own change). */
export const POST = route({
  admin: "users.profile",
  body: adminRenameUsernameSchema,
  response: adminRenameUsernameDto,
  handler: ({ admin, body, params }) => adminRenameUsername(admin, params.id as string, body),
});
