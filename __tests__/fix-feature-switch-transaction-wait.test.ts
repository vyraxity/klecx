import { readFileSync } from "node:fs";
import path from "node:path";

// A switch change on preview failed with P2028 ("Unable to start a transaction in the
// given time"): Prisma's default 2 s wait for a connection is too short on a cold start.
describe("feature switch changes wait long enough for a connection", () => {
  const source = readFileSync(path.join(__dirname, "../server/flags.ts"), "utf8");

  it("passes a longer maxWait to every transaction in server/flags.ts", () => {
    expect(source).toMatch(/const SWITCH_TX_OPTIONS = \{ maxWait: 10_000, timeout: 15_000 \}/);
    const transactions = source.match(/db\.\$transaction\(/g) ?? [];
    const withOptions = source.match(/\],\s*SWITCH_TX_OPTIONS\s*\)/g) ?? [];
    expect(transactions.length).toBeGreaterThan(0);
    expect(withOptions.length).toBe(transactions.length);
  });
});
