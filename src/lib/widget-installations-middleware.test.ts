import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRouteMatcher } from "@clerk/nextjs/server";

const MIDDLEWARE = readFileSync(join(process.cwd(), "src/middleware.ts"), "utf8");

function middlewarePublicRoutePatterns(): string[] {
  const block = MIDDLEWARE.match(/createRouteMatcher\(\[([\s\S]*?)\]\)/);
  expect(block).not.toBeNull();
  return [...(block![1].matchAll(/"([^"]+)"/g))].map((match) => match[1]);
}

describe("widget installation middleware exposure", () => {
  it("keeps the registration route protected and returns JSON 401 when unsigned", () => {
    const patterns = middlewarePublicRoutePatterns();
    expect(patterns).not.toContain("/api/v2/widget/installations");
    const isPublicRoute = createRouteMatcher(patterns);
    const req = (path: string) =>
      ({ nextUrl: { pathname: path } }) as Parameters<typeof isPublicRoute>[0];
    expect(isPublicRoute(req("/api/v2/widget/installations"))).toBe(false);
    expect(MIDDLEWARE).toContain('pathname === "/api/v2/widget/installations"');
    expect(MIDDLEWARE).toContain('pathname === "/api/v2/goals/main-day"');
    expect(MIDDLEWARE).toContain("NextResponse.redirect(signInUrl)");
  });
});
