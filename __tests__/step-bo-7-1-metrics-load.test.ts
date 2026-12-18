/**
 * @jest-environment node
 *
 * Backoffice Step 7.1 — load: the backoffice's Metrics page reads
 * `GET /api/v1/admin/metrics` (≤ 92 days, computed from the raw rows) and
 * `GET /api/v1/admin/limit-hits`. Over a seeded year of activity (about
 * 110,000 AI calls with their ledger rows, a payment a day, 500 accounts and
 * their plan-limit hits), the longest range each allows answers in under 1 s.
 * (The cost routes read daily rollups; Step 3.2's test times them < 300 ms.)
 *
 * It seeds ~110,000 rows into the shared test database, which other suites
 * running beside it would see (the cost backfill script, for one), so it runs
 * on its own: `npm run test:load` (CI runs it after the main suite).
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { GET as metricsGET } from "@/app/api/v1/admin/metrics/route";
import { GET as limitHitsGET } from "@/app/api/v1/admin/limit-hits/route";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo71-load");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const MARK = "bo71load";
// A year away from other tests' data.
const YEAR_START = new Date("2031-01-01T00:00:00Z");
const CALLS_PER_DAY = 300;
const USERS = 500;

async function call(handler: typeof metricsGET, reqPath: string) {
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method: "GET",
    path: reqPath,
    perms: [...ADMIN_PERMISSIONS],
  });
  const req = new NextRequest(`http://localhost:3000${reqPath}`, {
    headers: { authorization: `Backoffice ${token}` },
  });
  return handler(req, { params: Promise.resolve({}) });
}

async function cleanup() {
  await db.$executeRaw`DELETE FROM generations WHERE prompt_version = ${MARK}`;
  await db.$executeRaw`DELETE FROM billing_events WHERE provider = ${MARK}`;
  await db.$executeRaw`DELETE FROM usage_limit_hits WHERE user_id LIKE ${`${MARK}_%`}`;
  // Ledger rows and credit accounts go with the users (cascade).
  await db.$executeRaw`DELETE FROM users WHERE id LIKE ${`${MARK}_%`}`;
}

const loadOnly = process.env.KLECX_LOAD_TEST === "true";

beforeAll(async () => {
  if (!loadOnly) return;
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await cleanup();
  const prefix = `${MARK}_`;
  await db.$executeRaw`
    INSERT INTO users (id, name, email, "emailVerified", "createdAt", "updatedAt")
    SELECT ${prefix} || i, 'Load ' || i, ${prefix} || i || '@example.com', true,
           ${YEAR_START}::timestamptz + (i % 365) * interval '1 day', now()
    FROM generate_series(1, ${USERS}::int) AS i`;
  await db.$executeRaw`
    INSERT INTO credit_accounts (id, user_id, allowance_plan, updated_at)
    SELECT ${prefix} || 'acc_' || i, ${prefix} || i,
           (ARRAY['FREE','LITE','STANDARD','PRO'])[1 + i % 4]::"PlanKey", now()
    FROM generate_series(1, ${USERS}::int) AS i`;
  // One call every ~5 minutes for a year, spread over the accounts and kinds.
  await db.$executeRaw`
    INSERT INTO generations (id, actor_id, billed_account_id, kind, status, model_key, provider_model_id,
                             prompt_version, idempotency_key, charged_credits, usage, error_code,
                             started_at, first_token_at, finished_at, created_at)
    SELECT gen_random_uuid()::text, ${prefix} || (1 + n % ${USERS}::int), ${prefix} || 'acc_' || (1 + n % ${USERS}::int),
           (ARRAY['TEXT','TEXT','ANNOTATION_REPLY','QUESTION_BATCH','SPEECH','TRANSCRIPTION','DOCUMENT_REVIEW'])[1 + n % 7]::"GenKind",
           CASE WHEN n % 50 = 0 THEN 'FAILED' ELSE 'COMPLETED' END::"GenStatus",
           CASE WHEN n % 3 = 0 THEN 'text-standard' ELSE 'text-economy' END, 'load-model',
           ${MARK}, ${MARK} || '-' || n, 12,
           '{"inputTokens":1200,"outputTokens":600,"searches":1,"searchQueries":2,"seconds":20}'::jsonb,
           CASE WHEN n % 50 = 0 THEN 'provider_error' END,
           t, t + interval '700 milliseconds', t + interval '4 seconds', t
    FROM generate_series(0, ${CALLS_PER_DAY * 365}::int - 1) AS n,
         LATERAL (SELECT ${YEAR_START}::timestamptz + n * (interval '1 day' / ${CALLS_PER_DAY}::int) AS t) AS x`;
  await db.$executeRaw`
    INSERT INTO credit_ledger (id, account_id, type, plan_delta, topup_delta, plan_after, topup_after, idempotency_key, created_at)
    SELECT gen_random_uuid()::text, g.billed_account_id, 'SETTLE', -12, 0, 100, 0, ${MARK} || '-l-' || g.id, g.created_at
    FROM generations g WHERE g.prompt_version = ${MARK}`;
  await db.$executeRaw`
    INSERT INTO billing_events (id, provider, provider_event_id, type, payload, status, user_id, received_at)
    SELECT gen_random_uuid()::text, ${MARK}, 'evt_' || d, 'subscription.paid',
           jsonb_build_object('eventType', 'subscription.paid', 'object',
             jsonb_build_object('last_transaction', jsonb_build_object('id', 'tx_' || d, 'amount_paid', 1999, 'tax_amount', 0))),
           'PROCESSED', ${prefix} || (1 + d % ${USERS}::int), ${YEAR_START}::timestamptz + d * interval '1 day'
    FROM generate_series(0, 364) AS d`;
  await db.$executeRaw`
    INSERT INTO usage_limit_hits (id, user_id, kind, day, count)
    SELECT gen_random_uuid()::text, ${prefix} || (1 + n % ${USERS}::int),
           (ARRAY['daily_credits','concurrency','searches'])[1 + n % 3],
           (${YEAR_START}::date + (n / 20)), 1 + n % 4
    FROM generate_series(0, 365 * 20 - 1) AS n`;
}, 180_000);

afterAll(async () => {
  if (!loadOnly || process.env.BO71_KEEP) return;
  await cleanup();
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
});

beforeEach(() => {
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

const describeLoad = process.env.KLECX_LOAD_TEST === "true" ? describe : describe.skip;

describeLoad("Backoffice Step 7.1 — Metrics over a seeded year answer in < 1 s", () => {
  test("seeded a year", async () => {
    expect(await db.generation.count({ where: { promptVersion: MARK } })).toBe(CALLS_PER_DAY * 365);
  });

  test.each([
    ["metrics, 92 days (the longest range)", metricsGET, "/api/v1/admin/metrics?from=2031-09-01&to=2031-12-02"],
    ["metrics, the default week", metricsGET, "/api/v1/admin/metrics?from=2031-12-01&to=2031-12-08"],
    ["limit hits, 92 days", limitHitsGET, "/api/v1/admin/limit-hits?from=2031-09-01&to=2031-12-02"],
  ])("%s", async (_name, handler, reqPath) => {
    await call(handler, reqPath); // warm-up (module and query plans)
    resetAdminJtisForTesting();
    const t0 = performance.now();
    const res = await call(handler, reqPath);
    const ms = performance.now() - t0;
    if (process.env.BO71_LOAD_VERBOSE) process.stdout.write(`${_name}: ${Math.round(ms)} ms\n`);
    expect(res.status).toBe(200);
    expect({ ms: Math.round(ms), under1s: ms < 1000 }).toMatchObject({ under1s: true });
  });
});
