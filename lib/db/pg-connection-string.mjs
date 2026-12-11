// Database connection strings for `pg` (the app's Prisma adapter and the
// scripts that open a `pg.Client`).
//
// pg 8 treats `sslmode=prefer`, `require` and `verify-ca` as `verify-full`
// (certificate and host name checked) and prints a SECURITY WARNING on every
// cold start, because pg 9 will give them libpq's weaker meaning. Hosted
// databases hand out URLs with `sslmode=require`, so the warning filled the
// deployment logs. Writing `verify-full` keeps exactly today's behaviour,
// stays as strict after the pg 9 upgrade, and silences the warning.
//
// A URL that opts into libpq semantics (`uselibpqcompat=true`), uses another
// mode (`disable`, `verify-full`, `no-verify`) or can't be parsed is returned
// unchanged.

const ALIASED_MODES = new Set(["prefer", "require", "verify-ca"]);

/**
 * @param {string} url
 * @returns {string}
 */
export function pgConnectionString(url) {
  if (!url) return url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const params = parsed.searchParams;
  const mode = params.get("sslmode");
  if (!mode || !ALIASED_MODES.has(mode) || params.has("uselibpqcompat")) return url;
  params.set("sslmode", "verify-full");
  return parsed.toString();
}
