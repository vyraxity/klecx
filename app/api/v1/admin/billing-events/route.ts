import { route } from "@/server/http/route";
import { adminBillingEventListDto, adminBillingEventsQuerySchema } from "@/lib/schemas/admin";
import { listAdminBillingEvents } from "@/server/services/admin-billing-events";

/** Backoffice Step 5.3: the billing events inbox (newest first; `attention=1` for the ones needing a person). */
export const GET = route({
  admin: "billing.read",
  query: adminBillingEventsQuerySchema,
  response: adminBillingEventListDto,
  handler: ({ admin, query }) => listAdminBillingEvents(admin, query),
});
