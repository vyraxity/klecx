import { route } from "@/server/http/route";
import { adminUserAuditPageDto, adminUserAuditQuerySchema } from "@/lib/schemas/admin";
import { listUserAudit } from "@/server/services/admin-users";

/** Backoffice Step 4.1: the person's full `audit_logs` history, newest first, by cursor. */
export const GET = route({
  admin: "users.read",
  query: adminUserAuditQuerySchema,
  response: adminUserAuditPageDto,
  handler: ({ admin, params, query }) => listUserAudit(admin, String(params.id ?? ""), query),
});
