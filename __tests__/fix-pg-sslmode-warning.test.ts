import { pgConnectionString } from "@/lib/db/pg-connection-string.mjs";

const base = "postgresql://u:p@db.example.com:5432/app";

describe("pgConnectionString (pg's sslmode SECURITY WARNING)", () => {
  it.each(["prefer", "require", "verify-ca"])(
    "writes sslmode=%s as verify-full, which pg already applies",
    (mode) => {
      const out = new URL(pgConnectionString(`${base}?sslmode=${mode}&connect_timeout=10`));
      expect(out.searchParams.get("sslmode")).toBe("verify-full");
      expect(out.searchParams.get("connect_timeout")).toBe("10");
      expect(out.username).toBe("u");
      expect(out.pathname).toBe("/app");
    }
  );

  it.each([
    base,
    `${base}?sslmode=disable`,
    `${base}?sslmode=verify-full`,
    `${base}?sslmode=no-verify`,
    `${base}?uselibpqcompat=true&sslmode=require`,
    "not a url",
    "",
  ])("leaves %p unchanged", (url) => {
    expect(pgConnectionString(url)).toBe(url);
  });

  it("pg no longer warns about the rewritten URL", () => {
    const warn = jest.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { parse } = require("pg-connection-string");
        const config = parse(pgConnectionString(`${base}?sslmode=require`));
        expect(config.ssl).toBeTruthy();
        expect(warn).not.toHaveBeenCalled();
        // Without the helper pg would warn (guards the test itself).
        parse(`${base}?sslmode=require`);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("SECURITY WARNING"));
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Better Auth's cookie plugin", () => {
  it("nextCookies is the last plugin, so cookies set by later after-hooks reach Next.js", async () => {
    const { auth } = await import("@/server/auth/auth");
    const ids = (auth.options.plugins ?? []).map((p: { id: string }) => p.id);
    expect(ids.at(-1)).toBe("next-cookies");
    expect(ids).toContain("two-factor");
  });
});
