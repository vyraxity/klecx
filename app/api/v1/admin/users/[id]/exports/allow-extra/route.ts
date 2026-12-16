import { route } from "@/server/http/route";
import { adminAllowExtraExportDto } from "@/lib/schemas/admin";
import { adminAllowExtraExport } from "@/server/services/admin-deletions";

/** Backoffice Step 4.4: the person's next export request skips the 24-hour limit once. */
export const POST = route({
  admin: "exports.manage",
  response: adminAllowExtraExportDto,
  handler: ({ admin, params }) => adminAllowExtraExport(admin, params.id as string),
});
