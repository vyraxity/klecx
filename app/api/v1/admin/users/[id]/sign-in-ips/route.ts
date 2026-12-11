import { route } from "@/server/http/route";
import { adminSignInIpsDto } from "@/lib/schemas/admin";
import { listSignInIps } from "@/server/services/admin-users";

/**
 * Backoffice Step 4.1: the person's sessions with IP address and browser.
 * Needs `users.ip.request` and a token carrying an approved reveal for this
 * person (`ipSubject` + `approvalId`, guide A3); audited `ADMIN_VIEWED_IPS`.
 */
export const GET = route({
  admin: "users.ip.request",
  response: adminSignInIpsDto,
  handler: ({ admin, params }) => listSignInIps(admin, String(params.id ?? "")),
});
