import { route } from "@/server/http/route";
import { adminMonitoringThresholdsDto } from "@/lib/schemas/admin";
import {
  monitoringThresholdsPatchSchema,
  readMonitoringThresholds,
  updateMonitoringThresholds,
} from "@/server/monitoring/thresholds";

/** Backoffice Step 3.5: read active monitoring alert thresholds and code defaults. */
export const GET = route({
  admin: "alerts.read",
  response: adminMonitoringThresholdsDto,
  handler: ({ admin }) => readMonitoringThresholds(admin),
});

/** Backoffice Step 3.5: update monitoring alert thresholds in `monitoring_settings` (audited). */
export const PUT = route({
  admin: "alerts.manage",
  body: monitoringThresholdsPatchSchema,
  response: adminMonitoringThresholdsDto,
  handler: ({ admin, body }) => updateMonitoringThresholds(admin, body),
});
