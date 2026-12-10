import { route } from "@/server/http/route";
import { adminResetTwoFactorDto } from "@/lib/schemas/admin";
import { adminResetTwoFactor } from "@/server/services/two-factor";

/**
 * Remove two-factor from an account whose owner lost their authenticator app
 * and backup codes, once support has verified who they are.
 */
export const POST = route({
  admin: "users.security",
  response: adminResetTwoFactorDto,
  handler: ({ admin, params }) => adminResetTwoFactor(admin, params.id as string),
});
