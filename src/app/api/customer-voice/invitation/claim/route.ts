import { NextResponse } from "next/server";
import { currentUser } from "@clerk/nextjs/server";
import { isSubscribedFromPublicMetadata } from "@/lib/onboarding-subscription-metadata";
import { readCustomerVoiceExperienceDay } from "@/lib/customer-voice/experience-age.server";
import { claimCustomerVoiceInvitation } from "@/lib/customer-voice/submit.server";
import { customerVoiceWindow } from "@/lib/customer-voice/windows";

/**
 * Claims the current invitation from server-derived experience age.
 * The request body is ignored. A failure still returns a normal response.
 */
export async function POST() {
  try {
    const user = await currentUser();
    if (!user?.id) {
      return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
    }
    if (!isSubscribedFromPublicMetadata(user.publicMetadata)) {
      return NextResponse.json({ ok: true, show: false, outcome: "ineligible" });
    }
    const timeZone =
      user.publicMetadata && typeof user.publicMetadata === "object"
        ? (user.publicMetadata as { timezone?: unknown }).timezone
        : undefined;
    const day = await readCustomerVoiceExperienceDay({
      clerkUserId: user.id,
      timeZone,
    });
    if (customerVoiceWindow(day) == null) {
      return NextResponse.json({
        ok: true,
        show: false,
        outcome: day == null ? "experience_age_unknown" : "ineligible",
      });
    }
    const claim = await claimCustomerVoiceInvitation({
      clerkUserId: user.id,
      experienceDay: day,
    });
    if (!claim.ok || !claim.show || !claim.id || !claim.milestoneKey || !claim.kind) {
      return NextResponse.json({
        ok: true,
        show: false,
        outcome: claim.ok ? claim.outcome : "unavailable",
      });
    }
    return NextResponse.json({
      ok: true,
      show: true,
      id: claim.id,
      milestoneKey: claim.milestoneKey,
      kind: claim.kind,
    });
  } catch {
    return NextResponse.json({ ok: true, show: false, outcome: "unavailable" });
  }
}
