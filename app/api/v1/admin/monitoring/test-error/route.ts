import { route } from "@/server/http/route";
import { throwTestError } from "@/server/services/admin-alerts";

/**
 * Step 10.2: throws on purpose, to check that an unexpected error reaches
 * Sentry and the logs with the same request id (the 500 response shows it).
 * Changes nothing but its audit row (Backoffice Step 6.3).
 */
export const POST = route({
  admin: "alerts.manage",
  handler: ({ admin }) => throwTestError(admin),
});
