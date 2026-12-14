import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeSessionUserId } from "@/lib/native-app/native-session-identity";

vi.mock("server-only", () => ({}));

const authMock = vi.fn();
vi.mock("@clerk/nextjs/server", () => ({
  auth: () => authMock(),
}));

import { GET } from "./route";

const ROUTE_SRC = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
const PAGE_SRC = readFileSync(
  new URL("../../../app/native-resume/page.tsx", import.meta.url),
  "utf8"
);

describe("native session identity", () => {
  beforeEach(() => {
    authMock.mockReset();
  });

  it("keeps a Clerk user id and drops anything else", () => {
    expect(nativeSessionUserId("user_abc123")).toBe("user_abc123");
    expect(nativeSessionUserId("user_a_b")).toBe("user_a_b");
    expect(nativeSessionUserId("pat@example.com")).toBeNull();
    expect(nativeSessionUserId("user_<script>")).toBeNull();
    expect(nativeSessionUserId(null)).toBeNull();
  });

  it("returns the signed-in Clerk user id without writing", async () => {
    authMock.mockResolvedValue({ userId: "user_member" });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ userId: "user_member" });
  });

  it("returns a null user id when signed out", async () => {
    authMock.mockResolvedValue({ userId: null });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: null });
  });

  it("reports a failed check instead of a sign-out when Clerk throws", async () => {
    authMock.mockRejectedValue(new Error("network"));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ userId: null, failed: true });
  });

  it("does not touch membership, cookies, or the post-sign-in router", () => {
    expect(ROUTE_SRC).not.toContain("supabase");
    expect(ROUTE_SRC).not.toContain("cookies(");
    expect(ROUTE_SRC).not.toContain("post-sign-in");
    expect(PAGE_SRC).not.toContain("supabase");
    expect(PAGE_SRC).not.toContain("redirect(");
    expect(PAGE_SRC).not.toContain("post-sign-in");
    expect(PAGE_SRC).not.toContain("observeAppSignIn");
  });
});
