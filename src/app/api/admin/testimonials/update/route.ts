import { NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase-server";
import { requireTylerAdmin } from "@/lib/auth/require-tyler-admin";

export const runtime = "nodejs";

type Payload = {
  id: string;
  displayName?: string | null;
  tags?: string[] | null;
  quote?: string | null;
};

function normalizeText(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const t = input.trim().replace(/\s+/g, " ");
  return t.length ? t : null;
}

function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];

  const tags = input
    .map((t) => normalizeText(t))
    .filter(Boolean) as string[];

  // Deduplicate
  return Array.from(new Set(tags)).slice(0, 10);
}

export async function POST(req: Request) {
  await requireTylerAdmin();

  let body: Payload;

  try {
    body = (await req.json()) as Payload;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON" },
      { status: 400 }
    );
  }

  const id = normalizeText(body.id);

  if (!id) {
    return NextResponse.json(
      { ok: false, error: "Missing testimonial id" },
      { status: 400 }
    );
  }

  if ("quote" in body || "displayName" in body || "anonymousAttribution" in body) {
    return NextResponse.json(
      { ok: false, reason: "material_change_requires_new_authorization" },
      { status: 409 }
    );
  }

  const tags = normalizeTags(body.tags);
  const update: Record<string, any> = { tags };

  const { data, error } = await supabaseServer
    .from("testimonials")
    .update(update)
    .eq("id", id)
    .select("id");

  if (error) {
    return NextResponse.json(
      { ok: false, error: error.message },
      { status: 500 }
    );
  }
  if (!data?.length) {
    return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });
  }

  return NextResponse.json({ ok: true });
}
