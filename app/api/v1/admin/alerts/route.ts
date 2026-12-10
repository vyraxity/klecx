import { z } from "zod";
import { route } from "@/server/http/route";
import { adminAlertListDto } from "@/lib/schemas/admin";
import { listAlerts } from "@/server/monitoring/alerts";

/** Step 10.2: recent monitoring alerts, last seen first. */
export const GET = route({
  admin: "alerts.read",
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }),
  response: adminAlertListDto,
  handler: ({ query }) => listAlerts(query.limit ?? 50),
});
