import { route } from "@/server/http/route";
import { adminSendPasswordLinkDto } from "@/lib/schemas/admin";
import { adminSendPasswordLink } from "@/server/services/admin-access-recovery";

/**
 * Backoffice Step 4.3: emails the person a set-password link (Better Auth's
 * reset token). Works for accounts without a password: using the link adds one.
 */
export const POST = route({
  admin: "users.security",
  response: adminSendPasswordLinkDto,
  handler: ({ admin, params }) => adminSendPasswordLink(admin, params.id as string),
});
