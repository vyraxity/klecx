// Mobile upgrade Step M4 — the phone report of `scripts/lighthouse.mjs`.
//
// Lighthouse's own mobile settings (no preset): a simulated mid-range phone,
// about 4× slower processor and slow 4G (MOBILE_UPGRADE.md §1). For now it's a
// report only: the numbers are printed, written to
// `.lighthouseci/reports/phone-summary.md` and to the GitHub job summary, and
// compared with the targets of MOBILE_UPGRADE.md §1, but a page below them
// fails nothing. Step M14 turns the targets into failures.
import fs from "node:fs";

/** Which passes to run: `--desktop`, `--phone`, or both (the default). */
export function passesFrom(argv) {
  const desktop = argv.includes("--desktop");
  const phone = argv.includes("--phone");
  return desktop || phone ? { desktop, phone } : { desktop: true, phone: true };
}

/** MOBILE_UPGRADE.md §1: "≥ 80 on marketing and sign-in, ≥ 70 on app pages, CLS < 0.1, TBT < 600 ms". */
export const PHONE_TARGETS = {
  marketing: { performance: 0.8, cls: 0.1, tbtMs: 600 },
  "sign-in": { performance: 0.8, cls: 0.1, tbtMs: 600 },
  app: { performance: 0.7, cls: 0.1, tbtMs: 600 },
};

const METRICS = {
  fcpMs: "first-contentful-paint",
  lcpMs: "largest-contentful-paint",
  tbtMs: "total-blocking-time",
  cls: "cumulative-layout-shift",
  speedIndexMs: "speed-index",
};

/**
 * One row per page of a group, from the representative (median) run that
 * `lhci upload --target=filesystem` lists in its manifest: the scores, the
 * metrics, and which of the group's targets the page misses.
 */
/**
 * @param {string} group
 * @param {string} manifestPath
 * @returns {Array<{ group: string, page: string, performance: number | null, accessibility: number | null, bounced: boolean, misses: string[], fcpMs: number | null, lcpMs: number | null, tbtMs: number | null, cls: number | null, speedIndexMs: number | null }>}
 */
export function phoneRows(group, manifestPath) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return [];
  }
  const target = PHONE_TARGETS[group];
  /** @type {ReturnType<typeof phoneRows>} */
  const rows = [];
  for (const run of manifest.filter((r) => r.isRepresentativeRun)) {
    let report;
    try {
      report = JSON.parse(fs.readFileSync(run.jsonPath, "utf8"));
    } catch {
      continue;
    }
    const row = {
      group,
      page: new URL(run.url).pathname,
      performance: report.categories?.performance?.score ?? null,
      accessibility: report.categories?.accessibility?.score ?? null,
      // A signed-in page that bounced to sign-in is scored as the sign-in page.
      bounced: new URL(report.finalDisplayedUrl ?? run.url).pathname !== new URL(run.url).pathname,
      misses: [],
    };
    for (const [key, id] of Object.entries(METRICS)) row[key] = report.audits?.[id]?.numericValue ?? null;
    if (target) {
      if (row.performance !== null && row.performance < target.performance) row.misses.push(`performance < ${Math.round(target.performance * 100)}`);
      if (row.tbtMs !== null && row.tbtMs >= target.tbtMs) row.misses.push(`TBT ≥ ${target.tbtMs} ms`);
      if (row.cls !== null && row.cls >= target.cls) row.misses.push(`CLS ≥ ${target.cls}`);
    }
    rows.push(row);
  }
  return rows;
}

const score = (s) => (s === null ? "–" : String(Math.round(s * 100)));
const seconds = (ms) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)} s`);
const millis = (ms) => (ms === null ? "–" : `${Math.round(ms).toLocaleString("en-US")} ms`);
const shift = (v) => (v === null ? "–" : v.toFixed(3));

/**
 * The report as a Markdown table (the same columns as MOBILE_UPGRADE.md §1).
 * @param {ReturnType<typeof phoneRows>} rows
 * @param {{ missing?: string[] }} [options] groups that couldn't be measured
 */
export function phoneSummaryMarkdown(rows, { missing = [] } = {}) {
  const lines = [
    "## Lighthouse on a phone (report only)",
    "",
    "Lighthouse's mobile settings: simulated mid-range phone (about 4× slower processor, slow 4G). Median of 3 runs. Targets (MOBILE_UPGRADE.md §1): performance ≥ 80 on marketing and sign-in, ≥ 70 on app pages, TBT < 600 ms, CLS < 0.1. A page below them fails nothing yet (Step M14).",
    "",
    "| Page | Performance | Accessibility | FCP | LCP | TBT | CLS | Speed Index | Targets |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const r of rows) {
    const targets = r.bounced ? "ended on sign-in: not this page's numbers" : r.misses.length ? `below: ${r.misses.join(", ")}` : "met";
    lines.push(
      `| \`${r.page}\` | ${score(r.performance)} | ${score(r.accessibility)} | ${seconds(r.fcpMs)} | ${seconds(r.lcpMs)} | ${millis(r.tbtMs)} | ${shift(r.cls)} | ${seconds(r.speedIndexMs)} | ${targets} |`
    );
  }
  if (missing.length) lines.push("", `No phone report for: ${missing.join(", ")} (see the log above).`);
  return lines.join("\n") + "\n";
}

/**
 * Writes the summary next to the reports and, in GitHub Actions, to the job summary.
 * @param {string} markdown
 * @param {string} file
 * @param {Record<string, string | undefined>} [env]
 */
export function writePhoneSummary(markdown, file, env = process.env) {
  fs.writeFileSync(file, markdown);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
