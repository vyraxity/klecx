import { route } from "@/server/http/route";
import { adminClearDisputeDto, adminClearDisputeSchema } from "@/lib/schemas/admin";
import { clearAdminDispute } from "@/server/services/admin-subscriptions";

/** Backoffice Step 5.1: settle a dispute (DISPUTED → ACTIVE / CANCELED / EXPIRED); lifts `billing_frozen`. */
export const POST = route({
  admin: "billing.manage",
  body: adminClearDisputeSchema,
  response: adminClearDisputeDto,
  handler: ({ admin, body, params }) => clearAdminDispute(admin, String(params.id ?? ""), body),
});
