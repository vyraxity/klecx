import { route } from "@/server/http/route";
import { adminRefundApprovalDto, adminRefundApprovalSchema } from "@/lib/schemas/admin";
import { recordRefundApproval } from "@/server/services/admin-subscriptions";

/** Backoffice Step 5.1: record who approved a refund (the refund is issued in Creem's dashboard). */
export const POST = route({
  admin: "billing.manage",
  body: adminRefundApprovalSchema,
  response: adminRefundApprovalDto,
  handler: ({ admin, body }) => recordRefundApproval(admin, body),
});
