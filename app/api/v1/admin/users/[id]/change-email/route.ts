import { route } from "@/server/http/route";
import { adminChangeEmailDto, adminChangeEmailSchema } from "@/lib/schemas/admin";
import { adminChangeEmail } from "@/server/services/admin-access-recovery";

/**
 * Backoffice Step 4.3: support changes the email of a person who lost their
 * inbox (identity verified; step-up in the backoffice). The new address is
 * marked verified, every session ends, and both addresses get an email.
 */
export const POST = route({
  admin: "users.security",
  body: adminChangeEmailSchema,
  response: adminChangeEmailDto,
  handler: ({ admin, body, params }) => adminChangeEmail(admin, params.id as string, body),
});
