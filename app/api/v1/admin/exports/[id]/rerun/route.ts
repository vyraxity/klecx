import { after } from "next/server";
import { route } from "@/server/http/route";
import { adminRerunExportDto } from "@/lib/schemas/admin";
import { adminRerunExport } from "@/server/services/admin-deletions";
import { buildDataExport, savedUiLocale } from "@/server/services/data-export";

/**
 * Backoffice Step 4.4: build a failed export again (a new export of the same
 * person). Answers at once; the ZIP is built after the response and the person
 * gets the usual "your data is ready" email.
 */
export const POST = route({
  admin: "exports.manage",
  response: adminRerunExportDto,
  handler: async ({ admin, params }) => {
    const { userId, export: created } = await adminRerunExport(admin, params.id as string);
    const locale = await savedUiLocale(userId);
    const build = () => buildDataExport(created.id, { locale });
    try {
      after(build);
    } catch {
      // Outside a Next request (tests, scripts): start it now.
      void build();
    }
    return { export: created };
  },
});
