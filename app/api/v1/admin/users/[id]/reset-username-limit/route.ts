import { route } from "@/server/http/route";
import { adminSuccessDto } from "@/lib/schemas/admin";
import { resetUsernameLimit } from "@/server/services/username";

/** Step 7.1: let a person change their username again (resets the change counter). */
export const POST = route({
  admin: "users.profile",
  response: adminSuccessDto,
  handler: ({ admin, params }) => resetUsernameLimit(admin, params.id as string),
});
