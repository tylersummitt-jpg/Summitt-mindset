import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

const SOB_ONBOARDING_PATHS = [
  "/onboarding",
  "/onboarding/identity",
  "/onboarding/commitment",
  "/onboarding/review",
  "/onboarding/sms",
  "/onboarding/complete",
] as const;

function readSrc(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8");
}

const CANONICAL_PAGE_FILES: Record<(typeof SOB_ONBOARDING_PATHS)[number], string> = {
  "/onboarding": "src/app/onboarding/page.tsx",
  "/onboarding/identity": "src/app/onboarding/identity/page.tsx",
  "/onboarding/commitment": "src/app/onboarding/commitment/page.tsx",
  "/onboarding/review": "src/app/onboarding/review/page.tsx",
  "/onboarding/sms": "src/app/onboarding/sms/page.tsx",
  "/onboarding/complete": "src/app/onboarding/complete/page.tsx",
};

describe("SoB onboarding guards", () => {
  it("gates module has no needs_why or life_desires checks", () => {
    const src = readSrc("src/lib/onboarding-sob-gates.ts");
    expect(src).not.toMatch(/\|\s*"needs_why"/);
    expect(src).not.toMatch(/\.from\(["']life_desires/);
    expect(src).not.toContain("needs_cutover");
    expect(src).toContain("review_acknowledged_at");
    expect(src).toContain("resolveOnboardingSobRedirect");
    expect(src).toContain("getOnboardingSobStatus");
    expect(src).toContain("MEMBER_APP_HOME_PATH");
    expect(src).toContain('from "@/lib/member-app-home-path"');
    expect(src).toContain("export { MEMBER_APP_HOME_PATH }");
    expect(src).not.toMatch(/export const MEMBER_APP_HOME_PATH\s*=/);
  });

  it("member-app-home-path owns Victory Room route constant (client-safe)", () => {
    const home = readSrc("src/lib/member-app-home-path.ts");
    expect(home).toContain('MEMBER_APP_HOME_PATH = "/dashboard/victory-room"');
    expect(home).not.toContain("server-only");
    expect(home).not.toContain("supabase-server");
  });

  it("page guard uses centralized resolver", () => {
    const src = readSrc("src/lib/onboarding-sob-page-guard.ts");
    expect(src).toContain("resolveOnboardingVisit");
    expect(src).toContain("return visit.decision");
  });

  it("all six canonical onboarding pages call requireOnboardingSobPath", () => {
    for (const path of SOB_ONBOARDING_PATHS) {
      const file = CANONICAL_PAGE_FILES[path];
      const src = readSrc(file);
      expect(src, `${path} should use requireOnboardingSobPath`).toContain(
        "requireOnboardingSobPath"
      );
    }
  });

  it("post-sign-in, dashboard, and peripheral layouts use centralized incomplete routing", () => {
    const postSignIn = readSrc("src/app/post-sign-in/page.tsx");
    expect(postSignIn).toContain("getOnboardingSobStatus");
    expect(postSignIn).toContain("MEMBER_APP_HOME_PATH");
    expect(postSignIn).toContain("redirect(MEMBER_APP_HOME_PATH)");
    expect(postSignIn).not.toMatch(/redirect\("\/dashboard"\)/);
    expect(postSignIn).not.toContain('redirect("/onboarding")');

    const dashboardLayout = readSrc("src/app/dashboard/layout.tsx");
    expect(dashboardLayout).toContain("getOnboardingSobStatus");
    expect(dashboardLayout).not.toContain('redirect("/onboarding")');

    for (const rel of [
      "src/app/coach/complete/layout.tsx",
      "src/app/coach/setup/layout.tsx",
      "src/app/guide/layout.tsx",
      "src/app/dashboard/day/[day]/layout.tsx",
    ]) {
      const src = readSrc(rel);
      expect(src, rel).toContain("redirectIfOnboardingIncomplete");
      expect(src, rel).not.toContain('redirect("/onboarding")');
    }
  });

  it("no /api/onboarding/why route exists", () => {
    expect(existsSync(join(ROOT, "src/app/api/onboarding/why"))).toBe(false);
    expect(existsSync(join(ROOT, "src/app/api/onboarding/why/route.ts"))).toBe(false);
  });

  it("identity API does not write life_desires and saves through the transactional identity function", () => {
    const src = readSrc("src/app/api/onboarding/identity/route.ts");
    expect(src).not.toContain("life_desires");
    expect(src).not.toContain("clearProposedCommitmentReviewAcknowledgment");
    expect(src).toContain("persistOnboardingIdentity");
    expect(src).toContain("export async function PUT");
    expect(src).toContain("ok: true");
    expect(src).toContain("identity_anchor_text: result.identityAnchorText");
  });

  it("identity page loads one fail-closed member-owned read for the form and save start", () => {
    const page = readSrc("src/app/onboarding/identity/page.tsx");
    expect(page).not.toContain("loadIdentityOnboardingDraft");
    expect(page).toContain("loadActiveOnboardingImportantPeople");
    expect(page).toContain("initialImportantPeople");
    expect(page).toContain("initialIntakeOrigin");
    expect(page).toContain("initialUseMineAnyway");
    expect(page).toContain("Could not load your identity. Reload this page to try again.");
    expect(page).not.toContain("people_summary");
  });

  it("unfinished visit reads deletion without a live membership lookup", () => {
    const src = readSrc("src/lib/onboarding-sob-gates.ts");
    const visit = src.slice(src.indexOf("export async function getOnboardingVisitDecision"));
    expect(visit).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(visit).toContain('receipt.state !== "absent"');
    const verified = visit.slice(
      visit.indexOf('receipt.state === "verified"'),
      visit.indexOf('receipt.state !== "absent"')
    );
    expect(verified).toContain("currentAccessAllowsSetup");
    const incomplete = visit.slice(visit.indexOf('receipt.state !== "absent"'));
    expect(incomplete).toContain("evaluateEntitlementRestorationForAccountDeletion");
    expect(incomplete).not.toContain("readFinishSetupMembership");
    expect(incomplete).not.toContain("currentAccessAllowsSetup");
  });

  it("SMS API uses one Finish Setup PUT and refuses the legacy POST", () => {
    const src = readSrc("src/app/api/onboarding/sms/route.ts");
    expect(src).toContain("export async function PUT");
    expect(src).toContain("runFinishSetup");
    expect(src).toContain("readFinishSetupReceipt");
    expect(src).toContain('kind: "submit"');
    expect(src).toContain('kind: "resume"');
    expect(src).toContain("setup_verified");
    expect(src).toContain("This page is out of date. Refresh and check your setup.");
    expect(src).not.toContain("updateClerkPublicMetadata");
    expect(src).not.toContain("syncSmsAudience");
    expect(src).not.toMatch(/\|\s*"needs_why"/);
    expect(src).not.toMatch(/\.from\(["']life_desires/);
    const complete = readSrc("src/app/api/onboarding/complete/route.ts");
    expect(complete).toContain("This page is out of date. Refresh and check your setup.");
    expect(complete).not.toContain("runSobCompleteOnboardingActivation");
    expect(complete).not.toContain("healSmsAudience");
  });

  it("legacy relationships API is not writable (410 Gone)", () => {
    const src = readSrc("src/app/api/onboarding/relationships/route.ts");
    expect(src).toContain("410");
    expect(src).toContain("retired");
    expect(src).not.toContain("people_summary");
    expect(src).not.toContain("supabaseServer");
  });

  it("review acknowledgment migration exists", () => {
    const sql = readSrc(
      "supabase/migrations/20260602120000_sob_review_acknowledgement.sql"
    );
    expect(sql).toContain("review_acknowledged_at TIMESTAMPTZ NULL");
    expect(sql).not.toMatch(/life_desires/i);
  });

  it("legacy onboarding pages redirect without collecting data", () => {
    const relationships = readSrc("src/app/onboarding/relationships/page.tsx");
    expect(relationships).toContain('redirect("/onboarding/identity")');
    expect(relationships).not.toContain("life_desires");
    expect(relationships).not.toMatch(/<form/i);

    const pressure = readSrc("src/app/onboarding/pressure/page.tsx");
    expect(pressure).toContain('redirect("/onboarding/commitment")');
    expect(pressure).not.toContain("life_desires");

    const why = readSrc("src/app/onboarding/why/page.tsx");
    expect(why).toContain('redirect("/onboarding/identity")');
    expect(why).not.toMatch(/My Why/i);
    expect(why).not.toContain("life_desires");
  });
});
