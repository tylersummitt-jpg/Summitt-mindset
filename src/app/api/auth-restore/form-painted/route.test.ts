import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const painted = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@/lib/auth-restore-diagnostic.server", () => ({
  noteAuthRestoreFormPainted: painted,
}));

import { POST } from "@/app/api/auth-restore/form-painted/route";

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://summittmindset.com/api/auth-restore/form-painted", {
    method: "POST",
    headers: { origin: "https://summittmindset.com", ...headers },
    body,
  });
}

describe("POST /api/auth-restore/form-painted", () => {
  beforeEach(() => {
    painted.mockReset();
    painted.mockResolvedValue(undefined);
  });

  it("accepts an empty same-origin body and returns 204", async () => {
    const response = await POST(request("{}", { "sec-fetch-site": "same-origin" }));
    expect(response.status).toBe(204);
    expect(painted).toHaveBeenCalledOnce();
  });

  it("does not record a cross-site call or a body that names an account", async () => {
    const crossSite = await POST(
      request("{}", { origin: "https://evil.example", "sec-fetch-site": "cross-site" })
    );
    const named = await POST(
      request(JSON.stringify({ clerkUserId: "user_tyler", code: "123456", cookie: "secret" }), {
        "sec-fetch-site": "same-origin",
      })
    );
    expect(crossSite.status).toBe(204);
    expect(named.status).toBe(204);
    expect(painted).not.toHaveBeenCalled();
  });

  it("still returns 204 when the recorder throws", async () => {
    painted.mockRejectedValue(new Error("db down"));
    const response = await POST(request("{}"));
    expect(response.status).toBe(204);
  });
});

describe("auth restore source boundaries", () => {
  const files = [
    "src/lib/auth-restore-diagnostic.ts",
    "src/lib/auth-restore-diagnostic.server.ts",
    "src/app/api/auth-restore/form-painted/route.ts",
    "src/components/app-sign-in/AuthRestoreFormBeacon.tsx",
    "src/app/admin/auth-restore-section.tsx",
  ];

  it("does not log, grant access, or touch billing and coaching", () => {
    const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
    expect(source).not.toContain("console.log");
    expect(source).not.toContain("console.info");
    expect(source).not.toContain("Authorization");
    expect(source).not.toContain("stripe");
    expect(source).not.toContain("onboardingCompleted");
    expect(source).not.toContain("summittSubscribed");
    expect(source).not.toContain("signOut");
    expect(source).not.toContain("localStorage");
    expect(source).not.toContain("document.cookie");
    expect(source).toContain("Never throws");
  });

  it("keeps the iPhone cold-launch address and the signed-in redirect", () => {
    const page = readFileSync("src/app/app/sign-in/page.tsx", "utf8");
    const middleware = readFileSync("src/middleware.ts", "utf8");
    expect(page.indexOf("observeAppSignIn")).toBeLessThan(page.indexOf("redirect(APP_POST_AUTH_PATH)"));
    expect(page).toContain("AuthRestoreFormBeacon");
    expect(page).not.toContain("redirect_url");
    expect(middleware).toContain('"/api/auth-restore/form-painted"');
    expect(middleware).toContain("AUTH_RESTORE_GATE_VALUE");
    expect(middleware).not.toMatch(/["']\/dashboard\(\.\*\)["']/);
  });
});
