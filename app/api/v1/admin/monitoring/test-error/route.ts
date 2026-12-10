import { route } from "@/server/http/route";

/**
 * Step 10.2: throws on purpose, to check that an unexpected error reaches
 * Sentry and the logs with the same request id (the 500 response shows it).
 * Changes nothing.
 */
export const POST = route({
  admin: "alerts.manage",
  handler: async () => {
    throw new Error("Monitoring test error (admin drill)");
  },
});
