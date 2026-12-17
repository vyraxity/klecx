import { route } from "@/server/http/route";
import { adminExtendMemberLimitGraceDto, adminExtendMemberLimitGraceSchema } from "@/lib/schemas/admin";
import { adminExtendMemberLimitGrace } from "@/server/services/admin-member-limits";

/** Backoffice Step 4.6: extend an owner's active collaborator-limit grace period (1–30 days). */
export const POST = route({
  admin: "collaborators.manage",
  body: adminExtendMemberLimitGraceSchema,
  response: adminExtendMemberLimitGraceDto,
  handler: ({ admin, body, params }) => adminExtendMemberLimitGrace(admin, params.id as string, body),
});
