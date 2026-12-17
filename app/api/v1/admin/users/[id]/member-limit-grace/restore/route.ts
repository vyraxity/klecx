import { route } from "@/server/http/route";
import { adminRestoreMemberLimitGraceDto, adminRestoreMemberLimitGraceSchema } from "@/lib/schemas/admin";
import { adminRestoreMemberLimit } from "@/server/services/admin-member-limits";

/** Backoffice Step 4.6: restore suspended collaborators within the owner's current plan limit. */
export const POST = route({
  admin: "collaborators.manage",
  body: adminRestoreMemberLimitGraceSchema,
  response: adminRestoreMemberLimitGraceDto,
  handler: ({ admin, body, params }) => adminRestoreMemberLimit(admin, params.id as string, body),
});
