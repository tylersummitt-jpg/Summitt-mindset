import { auth } from "@clerk/nextjs/server";

const NO_STORE = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
} as const;

const LEGACY_POST_ERROR =
  "This page is out of date. Refresh and check your setup.";

export async function POST() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return new Response(JSON.stringify({ ok: false, error: "Sign in to continue." }), {
        status: 401,
        headers: NO_STORE,
      });
    }
    return new Response(JSON.stringify({ ok: false, error: LEGACY_POST_ERROR }), {
      status: 409,
      headers: NO_STORE,
    });
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: "Setup could not be confirmed. Check my setup." }),
      { status: 503, headers: NO_STORE }
    );
  }
}
