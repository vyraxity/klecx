import { route } from "@/server/http/route";
import { adminUserExportsDto } from "@/lib/schemas/admin";
import { listUserExports } from "@/server/services/admin-deletions";

/** Backoffice Step 4.4: the person's data exports (status, size, counts; no links). */
export const GET = route({
  admin: "exports.manage",
  response: adminUserExportsDto,
  handler: ({ admin, params }) => listUserExports(admin, params.id as string),
});
