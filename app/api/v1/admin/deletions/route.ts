import { route } from "@/server/http/route";
import { adminDeletionListDto, adminDeletionsQuerySchema } from "@/lib/schemas/admin";
import { listDeletions } from "@/server/services/admin-deletions";

/** Backoffice Step 4.4: account deletions (pending, erased, failed), newest first. */
export const GET = route({
  admin: "users.deletion",
  query: adminDeletionsQuerySchema,
  response: adminDeletionListDto,
  handler: ({ admin, query }) => listDeletions(admin, query),
});
