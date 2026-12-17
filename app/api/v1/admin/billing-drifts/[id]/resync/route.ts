import { route } from "@/server/http/route";
import { adminResyncBillingDriftDto } from "@/lib/schemas/admin";
import { resyncBillingDrift } from "@/server/services/admin-billing-drifts";

/** Backoffice Step 5.5: read the subscription from the provider and apply the matching transition (never grants credits). */
export const POST = route({
  admin: "billing.manage",
  response: adminResyncBillingDriftDto,
  handler: ({ admin, params }) => resyncBillingDrift(admin, String(params.id ?? "")),
});
