import { route } from "@/server/http/route";
import { adminBillingEventDetailDto } from "@/lib/schemas/admin";
import { getAdminBillingEvent } from "@/server/services/admin-billing-events";

/** Backoffice Step 5.3: one billing event with its stored payload (personal details masked without `users.pii`). */
export const GET = route({
  admin: "billing.read",
  response: adminBillingEventDetailDto,
  handler: ({ admin, params }) => getAdminBillingEvent(admin, String(params.id ?? "")),
});
