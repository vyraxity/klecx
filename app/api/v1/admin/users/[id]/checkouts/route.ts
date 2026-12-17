import { route } from "@/server/http/route";
import { adminUserCheckoutsDto } from "@/lib/schemas/admin";
import { getAdminUserCheckouts } from "@/server/services/admin-billing-events";

/** Backoffice Step 5.3: the person's checkouts with their events, side by side ("I paid but my plan isn't active"). */
export const GET = route({
  admin: "billing.read",
  response: adminUserCheckoutsDto,
  handler: ({ admin, params }) => getAdminUserCheckouts(admin, String(params.id ?? "")),
});
