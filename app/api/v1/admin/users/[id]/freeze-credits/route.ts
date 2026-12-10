import { route } from "@/server/http/route";
import { adminOkDto, freezeCreditsSchema } from "@/lib/schemas/admin";
import { freezeCredits } from "@/server/services/account-moderation";

/** Step 8.6: freeze an account's credits (nothing may spend them). */
export const POST = route({
  admin: "users.moderate",
  body: freezeCreditsSchema,
  response: adminOkDto,
  handler: ({ admin, body, params }) => freezeCredits(admin, params.id as string, body),
});
