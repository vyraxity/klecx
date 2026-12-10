import { route } from "@/server/http/route";
import { adminOkDto } from "@/lib/schemas/admin";
import { unsuspendUser } from "@/server/services/account-moderation";

/** Step 8.6: lift a suspension. */
export const POST = route({
  admin: "users.moderate",
  response: adminOkDto,
  handler: ({ admin, params }) => unsuspendUser(admin, params.id as string),
});
