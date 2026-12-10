import { route } from "@/server/http/route";
import { adminPurgeSchema } from "@/lib/schemas/account-data";
import { adminPurgeDto } from "@/lib/schemas/admin";
import { adminPurgeDeletedAccount } from "@/server/services/account-deletion";

/**
 * Step 9.5: erase a deleted account now. Only after its grace period unless
 * `force` (a verified erasure request); never an account that isn't deleted (404).
 */
export const POST = route({
  admin: "users.erase",
  body: adminPurgeSchema,
  response: adminPurgeDto,
  handler: ({ admin, body, params }) => adminPurgeDeletedAccount(admin, params.id as string, Boolean(body.force)),
});
