import { route } from "@/server/http/route";
import { adminRestoreAccountDto, adminRestoreAccountSchema } from "@/lib/schemas/admin";
import { adminRestoreAccount } from "@/server/services/admin-deletions";

/** Backoffice Step 4.4: restore a deleted account, like the emailed restore link. */
export const POST = route({
  admin: "users.deletion",
  body: adminRestoreAccountSchema,
  response: adminRestoreAccountDto,
  handler: ({ admin, body, params }) => adminRestoreAccount(admin, params.id as string, body),
});
