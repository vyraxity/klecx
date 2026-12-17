import "server-only";
import { db } from "@/server/db/client";
import { errInfo, log } from "@/server/log";

/**
 * Throwaway-inbox domains refused at sign-up (Step 8.4, abuse guard for the
 * monthly Free credits, with one Free allowance per verified email and the
 * per-IP sign-up limit). A short list of the most used services; subdomains
 * match too. Extend it here when support sees a new one, or at runtime via
 * the `blocked_email_domains` table (Backoffice Step 4.7).
 */
export const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "20minutemail.com",
  "33mail.com",
  "discard.email",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getairmail.com",
  "getnada.com",
  "guerrillamail.biz",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.info",
  "guerrillamail.net",
  "guerrillamail.org",
  "guerrillamailblock.com",
  "harakirimail.com",
  "inboxkitten.com",
  "maildrop.cc",
  "mailinator.com",
  "mailinator.net",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "mytemp.email",
  "nada.email",
  "sharklasers.com",
  "spam4.me",
  "spamgourmet.com",
  "temp-mail.io",
  "temp-mail.org",
  "tempail.com",
  "tempinbox.com",
  "tempmail.com",
  "tempmail.dev",
  "tempmail.net",
  "tempmailo.com",
  "tempr.email",
  "throwawaymail.com",
  "trashmail.com",
  "trashmail.de",
  "trashmail.net",
  "yopmail.com",
  "yopmail.fr",
  "yopmail.net",
]);

/** How long each server instance caches the `blocked_email_domains` table (Backoffice Step 4.7). */
export const BLOCKED_DOMAIN_CACHE_MS = 60_000;

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Normalize and validate a domain name (e.g. `"Example.COM "` → `"example.com"`).
 * Returns `null` for full email addresses, URLs, single-label hosts, or invalid labels.
 */
export function normalizeBlockedDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase();
  if (domain.length < 3 || domain.length > 253) return null;
  if (domain.includes("@") || domain.includes("/") || domain.includes(":")) return null;
  const labels = domain.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return null;
  }
  const tld = labels[labels.length - 1]!;
  // Top-level domain must be at least 2 characters and not all numeric.
  if (tld.length < 2 || /^\d+$/.test(tld)) return null;
  return domain;
}

/** Extract the normalized domain part of an email address, or `""` if missing. */
export function extractEmailDomain(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return "";
  return trimmed.slice(at + 1);
}

/**
 * Return the matching domain from `set` (exact or parent domain for subdomains),
 * or `null` if none matches.
 */
function matchDomainInSet(domain: string, set: ReadonlySet<string>): string | null {
  if (!domain) return null;
  const parts = domain.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const candidate = parts.slice(i).join(".");
    if (set.has(candidate)) return candidate;
  }
  return null;
}

/** Synchronous check against the built-in throwaway-inbox list only. */
export function isDisposableEmail(email: string): boolean {
  const domain = extractEmailDomain(email);
  return matchDomainInSet(domain, DISPOSABLE_EMAIL_DOMAINS) !== null;
}

let cache: { at: number; domains: ReadonlySet<string> } | null = null;
let inflight: Promise<ReadonlySet<string>> | null = null;
/** Last list read successfully: kept through a table outage (review fix). */
let lastKnown: ReadonlySet<string> = new Set<string>();
/** Bumped by every invalidation, so a read that started before a change can't cache the old list. */
let generation = 0;

/** After a failed read, wait this long before trying the table again (review fix: no read per sign-up during an outage). */
export const BLOCKED_DOMAIN_RETRY_MS = 10_000;
/** A sign-up never waits longer than this for the table (review fix). */
export const BLOCKED_DOMAIN_READ_TIMEOUT_MS = 2_000;

/**
 * Load admin-blocked domains from `blocked_email_domains`, cached for 60 s per
 * server instance. If the table cannot be read (or takes longer than 2 s), log
 * a warning and use the last list read successfully (empty after a cold
 * start), retrying after 10 s, so a database hiccup never blocks legitimate
 * sign-ups and never forgets domains already known.
 */
async function loadAdminBlockedDomains(): Promise<ReadonlySet<string>> {
  if (cache && Date.now() - cache.at < BLOCKED_DOMAIN_CACHE_MS) {
    return cache.domains;
  }
  if (inflight) return inflight;
  let pending: Promise<ReadonlySet<string>> | null = null;
  pending = (async () => {
    const startedAt = generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = db.blockedEmailDomain.findMany({ select: { domain: true } });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("blocked domains read timed out")), BLOCKED_DOMAIN_READ_TIMEOUT_MS);
      });
      read.catch(() => undefined); // a late failure after the timeout isn't unhandled
      const rows = await Promise.race([read, timeout]);
      const domains: ReadonlySet<string> = new Set(rows.map((r) => r.domain));
      if (startedAt === generation) {
        cache = { at: Date.now(), domains };
        lastKnown = domains;
      }
      return domains;
    } catch (err) {
      log.warn({ err: errInfo(err) }, "blocked domains: could not read table; using the last known list");
      if (startedAt === generation) {
        // Try again after BLOCKED_DOMAIN_RETRY_MS instead of on every sign-up.
        cache = { at: Date.now() - BLOCKED_DOMAIN_CACHE_MS + BLOCKED_DOMAIN_RETRY_MS, domains: lastKnown };
      }
      return lastKnown;
    } finally {
      if (timer) clearTimeout(timer);
      if (inflight === pending) inflight = null;
    }
  })();
  inflight = pending;
  return pending;
}

/** Drop the in-process blocked-domain cache (called after admin add/remove and in tests). */
export function invalidateBlockedDomainsCache(): void {
  cache = null;
  inflight = null;
  generation += 1;
}

/** Tests only: also forget the last known list. */
export function resetBlockedDomainsCacheForTesting(): void {
  invalidateBlockedDomainsCache();
  lastKnown = new Set<string>();
}

/** The blocked domain (built-in or admin-added) that covers `domain` or one of its parents, or null. */
export async function blockingDomainFor(domain: string): Promise<{ domain: string; builtIn: boolean } | null> {
  const builtIn = matchDomainInSet(domain, DISPOSABLE_EMAIL_DOMAINS);
  if (builtIn) return { domain: builtIn, builtIn: true };
  const admin = matchDomainInSet(domain, await loadAdminBlockedDomains());
  return admin ? { domain: admin, builtIn: false } : null;
}

/**
 * Check whether an email address is blocked by either the built-in list or the
 * `blocked_email_domains` table (cached 60 s; falls back to the built-in list
 * on table outage). Subdomains match too.
 */
export async function isBlockedEmail(email: string): Promise<boolean> {
  const domain = extractEmailDomain(email);
  if (!domain) return false;
  if (matchDomainInSet(domain, DISPOSABLE_EMAIL_DOMAINS) !== null) return true;
  const adminDomains = await loadAdminBlockedDomains();
  return matchDomainInSet(domain, adminDomains) !== null;
}
