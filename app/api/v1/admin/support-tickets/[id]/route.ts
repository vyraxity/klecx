import { route } from "@/server/http/route";
import {
  adminSetTicketStatusDto,
  adminSetTicketStatusSchema,
  adminSupportTicketDto,
} from "@/lib/schemas/admin";
import { getAdminSupportTicket, setAdminSupportTicketStatus } from "@/server/services/admin-support";

/**
 * Backoffice Step 4.5: one ticket as the person sent it to support, with
 * 10-minute screenshot links, the person's plan and, for billing requests,
 * the refund check.
 */
export const GET = route({
  admin: "support.read",
  response: adminSupportTicketDto,
  handler: ({ admin, params }) => getAdminSupportTicket(admin, String(params.id ?? "")),
});

/** Backoffice Step 4.5: set the status; the person sees it in Settings → Support. */
export const PATCH = route({
  admin: "support.manage",
  body: adminSetTicketStatusSchema,
  response: adminSetTicketStatusDto,
  handler: ({ admin, body, params }) => setAdminSupportTicketStatus(admin, String(params.id ?? ""), body),
});
