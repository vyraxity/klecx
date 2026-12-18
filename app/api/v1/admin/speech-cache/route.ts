import { route } from "@/server/http/route";
import { adminSpeechCacheListDto, adminSpeechCacheQuerySchema } from "@/lib/schemas/admin";
import { listAdminSpeechCache } from "@/server/services/admin-speech-cache";

/**
 * Backoffice Step 6.5 (`ADMIN_CONSOLE.md` §17): list and filter read-aloud
 * cache entries (`speech_cache`) with live totals. Never returns text.
 */
export const GET = route({
  admin: "speech.manage",
  query: adminSpeechCacheQuerySchema,
  response: adminSpeechCacheListDto,
  handler: async ({ admin, query }) => listAdminSpeechCache(admin, query),
});
