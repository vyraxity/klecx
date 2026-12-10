import { route } from "@/server/http/route";
import { adminOkDto } from "@/lib/schemas/admin";
import { unfreezeCredits } from "@/server/services/account-moderation";

/** Step 8.6: unfreeze an account's credits. */
export const POST = route({
  admin: "users.moderate",
  response: adminOkDto,
  handler: ({ admin, params }) => unfreezeCredits(admin, params.id as string),
});
