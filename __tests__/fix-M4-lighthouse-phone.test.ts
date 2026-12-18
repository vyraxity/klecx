/**
 * Mobile upgrade Step M4: the phone report of `scripts/lighthouse.mjs`
 * (`scripts/lib/lighthouse-phone.mjs`). Lighthouse itself runs in the e2e
 * workflow; here, the summary it writes from lhci's manifest and reports.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PHONE_TARGETS,
  passesFrom,
  phoneRows,
  phoneSummaryMarkdown,
  writePhoneSummary,
} from "../scripts/lib/lighthouse-phone.mjs";

const BASE = "http://localhost:3100";
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type Run = { page: string; performance: number; tbt: number; cls: number; finalPage?: string; representative?: boolean };

/** A manifest like `lhci upload --target=filesystem` writes, with one JSON report per run. */
function manifest(runs: Run[]): string {
  const entries = runs.map((r, i) => {
    const jsonPath = path.join(dir, `run-${i}.json`);
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        finalDisplayedUrl: `${BASE}${r.finalPage ?? r.page}`,
        categories: { performance: { score: r.performance }, accessibility: { score: 0.98 } },
        audits: {
          "first-contentful-paint": { numericValue: 1500 },
          "largest-contentful-paint": { numericValue: 2000 },
          "total-blocking-time": { numericValue: r.tbt },
          "cumulative-layout-shift": { numericValue: r.cls },
          "speed-index": { numericValue: 6100 },
        },
      })
    );
    return { url: `${BASE}${r.page}`, isRepresentativeRun: r.representative ?? true, jsonPath };
  });
  const file = path.join(dir, "manifest.json");
  fs.writeFileSync(file, JSON.stringify(entries));
  return file;
}

describe("phone report", () => {
  it("runs both passes by default, or the one asked for", () => {
    expect(passesFrom([])).toEqual({ desktop: true, phone: true });
    expect(passesFrom(["--phone"])).toEqual({ desktop: false, phone: true });
    expect(passesFrom(["--desktop"])).toEqual({ desktop: true, phone: false });
  });

  it("keeps the targets of MOBILE_UPGRADE.md §1", () => {
    expect(PHONE_TARGETS.marketing).toEqual({ performance: 0.8, cls: 0.1, tbtMs: 600 });
    expect(PHONE_TARGETS["sign-in"]).toEqual({ performance: 0.8, cls: 0.1, tbtMs: 600 });
    expect(PHONE_TARGETS.app).toEqual({ performance: 0.7, cls: 0.1, tbtMs: 600 });
  });

  it("reads the median run of each page and names the targets it misses", () => {
    const file = manifest([
      { page: "/settings/usage", performance: 0.57, tbt: 1630, cls: 0.206 },
      { page: "/settings/usage", performance: 0.9, tbt: 10, cls: 0, representative: false },
      { page: "/workspaces", performance: 0.72, tbt: 400, cls: 0 },
    ]);
    const rows = phoneRows("app", file);
    expect(rows.map((r) => r.page)).toEqual(["/settings/usage", "/workspaces"]);
    expect(rows[0]).toMatchObject({ performance: 0.57, tbtMs: 1630, cls: 0.206, bounced: false });
    expect(rows.map((r) => r.misses)).toEqual([["performance < 70", "TBT ≥ 600 ms", "CLS ≥ 0.1"], []]);
    // Marketing's performance target is higher.
    expect(phoneRows("marketing", file).map((r) => r.misses)[1]).toEqual(["performance < 80"]);
  });

  it("flags a signed-in page that ended on sign-in", () => {
    const file = manifest([{ page: "/workspaces", finalPage: "/auth/login", performance: 0.9, tbt: 0, cls: 0 }]);
    const rows = phoneRows("app", file);
    expect(rows.map((r) => r.bounced)).toEqual([true]);
    expect(phoneSummaryMarkdown(rows)).toContain("ended on sign-in");
  });

  it("returns no rows when the manifest is missing", () => {
    expect(phoneRows("app", path.join(dir, "nope.json"))).toEqual([]);
  });

  it("writes a Markdown table with the plan's columns, to the file and the job summary", () => {
    const file = manifest([{ page: "/help", performance: 0.74, tbt: 1230, cls: 0.001 }]);
    const md = phoneSummaryMarkdown(phoneRows("marketing", file), { missing: ["app"] });
    expect(md).toContain("| Page | Performance | Accessibility | FCP | LCP | TBT | CLS | Speed Index | Targets |");
    expect(md).toContain("| `/help` | 74 | 98 | 1.5 s | 2.0 s | 1,230 ms | 0.001 | 6.1 s | below: performance < 80, TBT ≥ 600 ms |");
    expect(md).toContain("No phone report for: app");

    const out = path.join(dir, "phone-summary.md");
    const summary = path.join(dir, "step-summary.md");
    writePhoneSummary(md, out, { GITHUB_STEP_SUMMARY: summary });
    expect(fs.readFileSync(out, "utf8")).toBe(md);
    expect(fs.readFileSync(summary, "utf8")).toContain("Lighthouse on a phone");
    // Outside GitHub Actions only the file is written.
    fs.rmSync(summary);
    writePhoneSummary(md, out, {});
    expect(fs.existsSync(summary)).toBe(false);
  });
});
