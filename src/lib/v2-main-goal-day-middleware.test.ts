import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRouteMatcher } from "@clerk/nextjs/server";

const ROOT = process.cwd();
const MIDDLEWARE = readFileSync(join(ROOT, "src/middleware.ts"), "utf8");

function middlewarePublicRoutePatterns(): string[] {
  const block = MIDDLEWARE.match(/createRouteMatcher\(\[([\s\S]*?)\]\)/);
  expect(block).not.toBeNull();
  return [...(block![1].matchAll(/"([^"]+)"/g))].map((match) => match[1]);
}

function unauthenticatedJson401(pathname: string, authorization: string | null): boolean {
  const hasAuthorizationHeader = authorization !== null;
  return (
    pathname === "/api/v2/goals/main-day" ||
    (pathname === "/api/v2/goals/day-completion" && hasAuthorizationHeader)
  );
}

describe("main goal day middleware exposure", () => {
  it("keeps the widget routes protected and selects JSON 401 from Authorization presence only", () => {
    const patterns = middlewarePublicRoutePatterns();
    expect(patterns).not.toContain("/api/v2/goals/main-day");
    expect(patterns).not.toContain("/api/v2/goals/day-completion");
    expect(patterns.some((pattern) => pattern.includes("/api/v2/goals"))).toBe(false);

    const isPublicRoute = createRouteMatcher(patterns);
    const req = (path: string) =>
      ({ nextUrl: { pathname: path } }) as Parameters<typeof isPublicRoute>[0];
    expect(isPublicRoute(req("/api/v2/goals/main-day"))).toBe(false);
    expect(isPublicRoute(req("/api/v2/goals/day-completion"))).toBe(false);

    expect(unauthenticatedJson401("/api/v2/goals/main-day", null)).toBe(true);
    expect(unauthenticatedJson401("/api/v2/goals/day-completion", null)).toBe(false);
    expect(unauthenticatedJson401("/api/v2/goals/day-completion", "Bearer")).toBe(true);
    expect(unauthenticatedJson401("/api/v2/goals/day-completion", "Bearer ")).toBe(true);
    expect(unauthenticatedJson401("/api/v2/goals/day-completion", "Basic abc")).toBe(true);
    expect(unauthenticatedJson401("/dashboard/victory-room", "Bearer token")).toBe(false);

    expect(MIDDLEWARE).toContain('pathname === "/api/v2/goals/main-day"');
    expect(MIDDLEWARE).toContain('pathname === "/api/v2/goals/day-completion" && hasAuthorizationHeader');
    expect(MIDDLEWARE).toContain('req.headers.has("authorization")');
    expect(MIDDLEWARE).toContain('reason: "unauthenticated"');
    expect(MIDDLEWARE).toContain("NextResponse.redirect(signInUrl)");
    expect(MIDDLEWARE).not.toContain('authorization.toLowerCase().startsWith("bearer ")');
  });
});
