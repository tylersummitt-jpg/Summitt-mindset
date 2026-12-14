"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function TestimonialActions({
  id,
  quote,
  attribution,
  websitePermission,
  marketingPermission,
  canApprove,
  approved,
  withdrawn,
}: {
  id: string;
  quote: string;
  attribution: string;
  websitePermission: boolean;
  marketingPermission: boolean;
  canApprove: boolean;
  approved: boolean;
  withdrawn: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const text = `${quote}\n— ${attribution}`;

  async function copy(label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNote(`${label} copied.`);
    } catch {
      setNote("The authorized text is on this card.");
    }
  }

  async function post(path: string) {
    if (pending) return;
    setPending(true);
    setNote(null);
    try {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        setNote("That change was not saved.");
        return;
      }
      setNote(body.outcome === "already_approved" || body.outcome === "already_unapproved" ? "Already in that state." : "Saved.");
      router.refresh();
    } catch {
      setNote("That change was not saved.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {websitePermission && !withdrawn ? (
        <button type="button" className="rounded-md border px-3 py-2 text-sm" onClick={() => void copy("Website text")}>
          Copy for website
        </button>
      ) : null}
      {marketingPermission && !withdrawn ? (
        <button type="button" className="rounded-md border px-3 py-2 text-sm" onClick={() => void copy("Marketing text")}>
          Copy for marketing
        </button>
      ) : null}
      {canApprove ? (
        <button
          type="button"
          className="rounded-md bg-gray-900 px-3 py-2 text-sm text-white disabled:opacity-50"
          disabled={pending}
          onClick={() => void post("/api/admin/testimonials/approve")}
        >
          Approve
        </button>
      ) : null}
      {approved && !withdrawn ? (
        <button
          type="button"
          className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
          disabled={pending}
          onClick={() => void post("/api/admin/testimonials/unapprove")}
        >
          Unapprove
        </button>
      ) : null}
      {note ? <p className="w-full text-sm text-gray-600">{note}</p> : null}
    </div>
  );
}
