import { auth } from "@clerk/nextjs/server";
import type { Metadata } from "next";
import { nativeSessionUserId } from "@/lib/native-app/native-session-identity";
import NativeResumeBridge from "./native-resume-bridge";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
  title: "Summitt Mindset",
};

/**
 * Authentication-only page for the iPhone shell.
 * It reports the Clerk user id and does not continue into membership routing.
 */
export default async function NativeResumePage() {
  let userId: string | null = null;
  let failed = false;
  try {
    const state = await auth();
    userId = nativeSessionUserId(state.userId);
  } catch {
    failed = true;
  }
  return <NativeResumeBridge userId={userId} failed={failed} />;
}
