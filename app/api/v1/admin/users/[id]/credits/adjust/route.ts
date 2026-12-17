import { route } from "@/server/http/route";
import { adminAdjustCreditsDto, adminAdjustCreditsSchema } from "@/lib/schemas/admin";
import { adminAdjustCredits } from "@/server/services/admin-credits";

/**
 * Backoffice Step 5.2: add or remove credits (`ADMIN_CONSOLE.md` §3). Needs an
 * `Idempotency-Key`; above the admin's limit (token claim `credits`) or 5,000
 * credits, only with an approval in the token (four eyes, guide A3).
 */
export const POST = route({
  admin: "credits.adjust",
  body: adminAdjustCreditsSchema,
  response: adminAdjustCreditsDto,
  handler: ({ admin, params, body }) => adminAdjustCredits(admin, String(params.id ?? ""), body),
});
