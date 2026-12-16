import { route } from "@/server/http/route";
import { adminSupportTicketsDto, adminSupportTicketsQuerySchema } from "@/lib/schemas/admin";
import { listAdminSupportTickets } from "@/server/services/admin-support";

/**
 * Backoffice Step 4.5: the support inbox (oldest first by default), by status,
 * topic or person. No message text here; the email only with `users.pii`.
 */
export const GET = route({
  admin: "support.read",
  query: adminSupportTicketsQuerySchema,
  response: adminSupportTicketsDto,
  handler: ({ admin, query }) => listAdminSupportTickets(admin, query),
});
