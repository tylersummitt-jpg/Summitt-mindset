import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { parseStorySubmission } from "@/lib/customer-voice/feedback-contract";
import { submitMemberStory } from "@/lib/customer-voice/submit.server";

/** Member story contract. Neither permission saves private feedback only. */
export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, reason: "invalid_json" }, { status: 400 });
  }
  const parsed = parseStorySubmission(body);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, reason: parsed.reason }, { status: 400 });
  }
  const result = await submitMemberStory({ clerkUserId: userId, submission: parsed.value });
  if (!result.ok) {
    return NextResponse.json({ ok: false, reason: result.reason }, { status: result.status });
  }
  return NextResponse.json({
    ok: true,
    outcome: result.outcome,
    id: result.id,
    disposition: result.disposition,
    acceptedQuote: result.acceptedQuote,
    acceptedDisplayName: result.acceptedDisplayName,
    anonymousAttribution: result.anonymousAttribution,
    websitePermission: result.websitePermission,
    marketingPermission: result.marketingPermission,
  });
}
