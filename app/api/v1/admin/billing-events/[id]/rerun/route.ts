import { route } from "@/server/http/route";
import { adminRerunBillingEventDto, adminRerunBillingEventSchema } from "@/lib/schemas/admin";
import { rerunAdminBillingEvent } from "@/server/services/admin-billing-events";

/** Backoffice Step 5.3: process a stored event again through the state machine (never a PROCESSED one). */
export const POST = route({
  admin: "billing.manage",
  body: adminRerunBillingEventSchema,
  response: adminRerunBillingEventDto,
  handler: ({ admin, body, params }) => rerunAdminBillingEvent(admin, String(params.id ?? ""), body),
});
