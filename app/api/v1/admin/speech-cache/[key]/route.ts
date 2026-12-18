import { route } from "@/server/http/route";
import { adminDeleteSpeechCacheDto } from "@/lib/schemas/admin";
import { deleteAdminSpeechCache } from "@/server/services/admin-speech-cache";

/**
 * Backoffice Step 6.5 (`ADMIN_CONSOLE.md` §17): delete one read-aloud cache
 * entry (file from storage first, then row; the next play regenerates it).
 */
export const DELETE = route({
  admin: "speech.manage",
  response: adminDeleteSpeechCacheDto,
  handler: async ({ admin, params }) => deleteAdminSpeechCache(admin, params.key as string),
});
