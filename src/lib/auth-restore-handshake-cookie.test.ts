import { readFileSync } from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { describe, expect, it } from "vitest";
import {
  AUTH_RESTORE_HANDSHAKE_REASON_COOKIE,
  AUTH_RESTORE_HANDSHAKE_REASON_HEADER,
  applyHandshakeReasonDirective,
  planHandshakeReasonCarry,
  sealSignInHandshakeReasonHeader,
  signHandshakeReasonCookie,
  writeHandshakeReasonCookie,
} from "@/lib/auth-restore-diagnostic";

/**
 * Synthetic provider cookies. Values are markers, not tokens.
 * The lines match what installed clerkMiddleware does: construct
 * NextResponse, then append each Set-Cookie with headers.append.
 */
const PROVIDER_SET_COOKIES = [
  "__session=synthetic-session; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60",
  "__client_uat=synthetic-uat; Path=/; Secure; SameSite=Lax; Max-Age=315360000",
  "__refresh_synthetic=synthetic-refresh; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=315360000",
  "__session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
  "__session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  "__session=synthetic-host; Path=/; HttpOnly; Secure",
  "__session=synthetic-domain; Domain=example.test; Path=/member; HttpOnly; Secure",
] as const;

const PROVIDER_REASON = "session-token-but-no-client-uat";
const SIGNING_KEY = "synthetic-test-key-16";

function providerLines(response: NextResponse): string[] {
  return response.headers.getSetCookie();
}

function appendProviderHeaders(response: NextResponse): void {
  for (const line of PROVIDER_SET_COOKIES) {
    response.headers.append("set-cookie", line);
  }
  response.headers.append("x-clerk-auth-reason", PROVIDER_REASON);
  response.headers.append("x-middleware-request-x-clerk-auth-status", "signed-out");
}

/**
 * Same order as src/middleware.ts after clerkMiddleware returns:
 * plan the diagnostic cookie, seal the verified reason, then write it
 * on the response Clerk already populated.
 */
async function applyInstalledDirective(
  response: NextResponse,
  requestPath: string,
  incomingCookie: string | null
): Promise<void> {
  await applyHandshakeReasonDirective(response, async () => {
    const rendersSignIn = !response.headers.get("location") && requestPath.startsWith("/app/sign-in");
    let plan: Awaited<ReturnType<typeof planHandshakeReasonCarry>>;
    try {
      plan = await planHandshakeReasonCarry({
        location: response.headers.get("location"),
        requestPath,
        incomingCookie,
        nowMs: Date.now(),
        key: SIGNING_KEY,
      });
    } catch {
      if (rendersSignIn) sealSignInHandshakeReasonHeader(response.headers, null);
      return;
    }
    if (plan.sealSignInReason) sealSignInHandshakeReasonHeader(response.headers, plan.reason);
    writeHandshakeReasonCookie(response.headers, plan, true);
  });
}

describe("installed handshake response cookies", () => {
  it("uses the middleware that writes the diagnostic cookie on Clerk's response", () => {
    const middleware = readFileSync("src/middleware.ts", "utf8");
    const outer = middleware.slice(middleware.lastIndexOf("export default"));
    expect(outer).toContain("writeHandshakeReasonCookie(response.headers");
    expect(outer).not.toContain("response.cookies");
    expect(outer.indexOf("await handleClerkRequest")).toBeLessThan(
      outer.indexOf("writeHandshakeReasonCookie")
    );
  });

  it("keeps provider Set-Cookie lines when recording a handshake redirect", async () => {
    const location =
      "https://clerk.example.test/v1/client/handshake?__clerk_hs_reason=session-token-but-no-client-uat";
    const response = NextResponse.redirect(location, 307);
    appendProviderHeaders(response);
    const before = providerLines(response);

    await applyInstalledDirective(response, "/member/home", null);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expect(response.headers.get("x-clerk-auth-reason")).toBe(PROVIDER_REASON);
    expect(response.headers.get("x-middleware-request-x-clerk-auth-status")).toBe("signed-out");
    const after = providerLines(response);
    for (const line of before) {
      expect(after).toContain(line);
    }
    expect(after.filter((line) => line.startsWith(`${AUTH_RESTORE_HANDSHAKE_REASON_COOKIE}=`))).toHaveLength(1);
    expect(after).toHaveLength(before.length + 1);
  });

  it("keeps provider Set-Cookie lines when clearing the handshake reason on sign-in", async () => {
    const incoming = await signHandshakeReasonCookie(PROVIDER_REASON, Date.now(), SIGNING_KEY);
    expect(incoming).toBeTruthy();
    const response = NextResponse.next();
    appendProviderHeaders(response);
    const before = providerLines(response);

    await applyInstalledDirective(response, "/app/sign-in", incoming);

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-clerk-auth-reason")).toBe(PROVIDER_REASON);
    expect(response.headers.get(`x-middleware-request-${AUTH_RESTORE_HANDSHAKE_REASON_HEADER}`)).toBe(
      PROVIDER_REASON
    );
    const after = providerLines(response);
    for (const line of before) {
      expect(after).toContain(line);
    }
    const diagnostic = after.filter((line) => line.startsWith(`${AUTH_RESTORE_HANDSHAKE_REASON_COOKIE}=`));
    expect(diagnostic).toHaveLength(1);
    expect(diagnostic[0]).toContain("Max-Age=0");
    expect(diagnostic[0]).toContain("Expires=");
    expect(after).toHaveLength(before.length + 1);
    expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
  });

  it("rejects an unsigned reason and a client-supplied reason header", async () => {
    const response = NextResponse.next();
    appendProviderHeaders(response);
    response.headers.set("x-middleware-override-headers", AUTH_RESTORE_HANDSHAKE_REASON_HEADER);
    response.headers.set(
      `x-middleware-request-${AUTH_RESTORE_HANDSHAKE_REASON_HEADER}`,
      "client-supplied"
    );
    const before = providerLines(response);

    await applyInstalledDirective(response, "/app/sign-in", "not-a-signed-reason");

    expect(response.headers.get(`x-middleware-request-${AUTH_RESTORE_HANDSHAKE_REASON_HEADER}`)).toBe("");
    const after = providerLines(response);
    for (const line of before) {
      expect(after).toContain(line);
    }
  });

  it("does not put the diagnostic Set-Cookie into the request cookie jar", async () => {
    const incoming = await signHandshakeReasonCookie(PROVIDER_REASON, Date.now(), SIGNING_KEY);
    expect(incoming).toBeTruthy();
    const request = new NextRequest("https://example.test/app/sign-in", {
      headers: { cookie: `${AUTH_RESTORE_HANDSHAKE_REASON_COOKIE}=${incoming}` },
    });
    const response = NextResponse.next();
    appendProviderHeaders(response);

    await applyInstalledDirective(response, "/app/sign-in", incoming);

    expect(request.cookies.get(AUTH_RESTORE_HANDSHAKE_REASON_COOKIE)?.value).toBe(incoming);
    expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
    const server = readFileSync("src/lib/auth-restore-diagnostic.server.ts", "utf8");
    expect(server).toContain("headerList.get(AUTH_RESTORE_HANDSHAKE_REASON_HEADER)");
    expect(server).not.toContain(".set(");
  });

  it("leaves provider cookies in place when the diagnostic write throws", async () => {
    const response = NextResponse.redirect(
      "https://clerk.example.test/v1/client/handshake?__clerk_hs_reason=session-token-but-no-client-uat",
      307
    );
    appendProviderHeaders(response);
    const before = providerLines(response);
    const append = response.headers.append.bind(response.headers);
    response.headers.append = (name: string, value: string) => {
      if (name.toLowerCase() === "set-cookie" && value.startsWith(`${AUTH_RESTORE_HANDSHAKE_REASON_COOKIE}=`)) {
        throw new Error("diagnostic write failed");
      }
      return append(name, value);
    };

    await applyInstalledDirective(response, "/member/home", null);

    expect(providerLines(response)).toEqual(before);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain("/v1/client/handshake");
  });
});
