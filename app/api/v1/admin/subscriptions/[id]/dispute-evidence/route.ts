import { route } from "@/server/http/route";
import { adminDisputeEvidenceDto, adminDisputeEvidenceQuerySchema } from "@/lib/schemas/admin";
import { getAdminDisputeEvidence } from "@/server/services/admin-dispute-evidence";

/**
 * Backoffice Step 5.4: dispute evidence pack (`ADMIN_CONSOLE.md` §2, `billing.read`).
 * Dates, credits, kinds and counts only (no content); sign-in IP addresses only
 * when the token carries an approved IP reveal for this person (`ipSubject` +
 * `approvalId`) and `users.ip.request`. Audited `ADMIN_EXPORTED_DISPUTE_EVIDENCE`.
 */
export const GET = route({
  admin: "billing.read",
  query: adminDisputeEvidenceQuerySchema,
  response: adminDisputeEvidenceDto,
  handler: ({ admin, params, query }) => getAdminDisputeEvidence(admin, String(params.id ?? ""), query),
});
