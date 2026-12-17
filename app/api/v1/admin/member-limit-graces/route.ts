import { route } from "@/server/http/route";
import { adminMemberLimitGracesDto, adminMemberLimitGracesQuerySchema } from "@/lib/schemas/admin";
import { listMemberLimitGraces } from "@/server/services/admin-member-limits";

/** Backoffice Step 4.6: collaborator-limit grace periods (active or enforced). */
export const GET = route({
  admin: "users.read",
  query: adminMemberLimitGracesQuerySchema,
  response: adminMemberLimitGracesDto,
  handler: ({ admin, query }) => listMemberLimitGraces(admin, query),
});
