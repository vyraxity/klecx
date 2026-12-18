#!/usr/bin/env node
/**
 * Backoffice Step 7.1 — "every admin write route writes an audit row".
 *
 * `route({ admin })` checks, after every successful admin write in a test, that
 * an `audit_logs` row was written (`server/admin/audit-check.ts`; a missing
 * row fails that test). This script proves every write route in
 * `server/admin/routes.ts` went through that check at least once: it runs the
 * admin tests with `ADMIN_AUDIT_RECORD_DIR` set (each audited write is
 * recorded there), then lists the write routes no test called successfully.
 *
 *   npm run check:admin-audit            # runs the admin API tests
 *   npm run check:admin-audit -- <jest args>
 *   npm run check:admin-audit -- --from <dir>   # a run already recorded there (CI)
 *
 * Needs the test database and environment, like `npm test`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
const routesSource = readFileSync(path.join(root, "server/admin/routes.ts"), "utf8");
const writeRoutes = [...routesSource.matchAll(/\{\s*method:\s*"(POST|PUT|PATCH|DELETE)",\s*path:\s*"([^"]+)"/g)].map(
  ([, method, pattern]) => ({ method, pattern })
);
if (writeRoutes.length === 0) {
  console.error("No write routes found in server/admin/routes.ts");
  process.exit(1);
}

function matches(pattern, pathname) {
  const a = pattern.split("/");
  const b = pathname.split("/");
  return a.length === b.length && a.every((seg, i) => seg.startsWith(":") || seg === b[i]);
}

const args = process.argv.slice(2);
const fromIndex = args.indexOf("--from");
const fromDir = fromIndex >= 0 ? args[fromIndex + 1] : undefined;
const dir = fromDir ?? mkdtempSync(path.join(tmpdir(), "klecx-admin-audit-"));
let status = 0;
if (!fromDir) {
  const jestArgs = args.length > 0 ? args : ["--ci", "--testPathPattern", "step-bo-|step-8-6"];
  const run = spawnSync("npx", ["jest", ...jestArgs], {
    stdio: "inherit",
    env: { ...process.env, ADMIN_AUDIT_RECORD_DIR: dir },
  });
  status = run.status ?? 1;
}

const seen = new Set();
for (const file of existsSync(dir) ? readdirSync(dir) : []) {
  for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
    const [method, pathname] = line.trim().split(" ");
    if (!method || !pathname) continue;
    const route = writeRoutes.find((r) => r.method === method && matches(r.pattern, pathname));
    if (route) seen.add(`${route.method} ${route.pattern}`);
  }
}
if (!fromDir) rmSync(dir, { recursive: true, force: true });

// Fails on purpose after writing its row (a drill); its own test checks the row.
const FAILS_ON_PURPOSE = new Set(["POST /api/v1/admin/monitoring/test-error"]);
const missing = writeRoutes.filter(
  (r) => !seen.has(`${r.method} ${r.pattern}`) && !FAILS_ON_PURPOSE.has(`${r.method} ${r.pattern}`)
);
console.log(`\nAdmin write routes audited by a test: ${writeRoutes.length - missing.length} of ${writeRoutes.length}`);
if (missing.length > 0) {
  console.error("No test called these write routes successfully (so their audit row is unchecked):");
  for (const r of missing) console.error(`  ${r.method} ${r.pattern}`);
}
if (status !== 0) {
  console.error("The tests failed (a failure may be an admin write that wrote no audit row).");
}
process.exit(status !== 0 || missing.length > 0 ? 1 : 0);
