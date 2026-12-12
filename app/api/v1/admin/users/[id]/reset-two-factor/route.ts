import { route } from "@/server/http/route";
import { adminResetTwoFactorDto, adminResetTwoFactorSchema } from "@/lib/schemas/admin";
import { adminResetTwoFactor } from "@/server/services/two-factor";

/**
 * Remove two-factor from an account whose owner lost their authenticator app
 * and backup codes, once support has verified who they are. Backoffice Step
 * 4.2: `identityCheck` (how they were verified) is required and audited.
 */
export const POST = route({
  admin: "users.security",
  body: adminResetTwoFactorSchema,
  response: adminResetTwoFactorDto,
  handler: ({ admin, body, params }) => adminResetTwoFactor(admin, params.id as string, body),
});
