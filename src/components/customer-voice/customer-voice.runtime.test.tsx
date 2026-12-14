import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomerVoiceInviteCard } from "./customer-voice-invitation";
import { invitationPrompt } from "@/lib/customer-voice/prompts";
import { requestCustomerVoiceInvitation, resetCustomerVoiceInvitationRequest } from "@/lib/customer-voice/invitation-client";

const claim = {
  show: true as const,
  id: "11111111-1111-4111-8111-111111111111",
  milestoneKey: "early_private_feedback",
  kind: "private_feedback" as const,
};

afterEach(() => {
  cleanup();
  resetCustomerVoiceInvitationRequest();
  vi.unstubAllGlobals();
});

describe("Victory Room invitation card", () => {
  it("opens the early scale only after the primary action and keeps text after a failed save", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/presented")) {
        return new Response(JSON.stringify({ ok: true, outcome: "presented" }), { status: 200 });
      }
      if (url.endsWith("/api/feedback")) {
        expect(JSON.parse(String(init?.body)).idempotencyKey).toEqual(expect.any(String));
        return new Response(JSON.stringify({ ok: false, reason: "db_write_failed" }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const prompt = invitationPrompt(claim.milestoneKey, claim.kind);
    expect(prompt).not.toBeNull();
    render(<CustomerVoiceInviteCard claim={claim} prompt={prompt!} />);
    expect(screen.getByRole("heading", { name: "How's your experience been so far?" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Excellent" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Share feedback" }));
    await user.click(screen.getByRole("radio", { name: "Good" }));
    const note = screen.getByRole("textbox");
    await user.type(note, "Keep the morning text.");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Your words are still here.");
    expect((note as HTMLTextAreaElement).value).toBe("Keep the morning text.");
  });

  it("sends a constructive story without public permission for a story invitation", async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/story")) {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          ok: true,
          disposition: "private",
          acceptedQuote: "Make the first week clearer.",
          acceptedDisplayName: null,
          anonymousAttribution: false,
          websitePermission: false,
          marketingPermission: false,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const prompt = invitationPrompt("progress_story", "member_story");
    render(
      <CustomerVoiceInviteCard
        claim={{ ...claim, milestoneKey: "progress_story", kind: "member_story" }}
        prompt={prompt!}
      />
    );
    await user.click(screen.getByRole("button", { name: "Answer" }));
    await user.click(screen.getByRole("button", { name: "Not yet" }));
    await user.type(screen.getByRole("textbox"), "Make the first week clearer.");
    await user.click(screen.getByRole("button", { name: "Save privately" }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      websitePermission: false,
      marketingPermission: false,
      anonymousAttribution: false,
      invitationId: claim.id,
      quote: "Make the first week clearer.",
    });
    expect(screen.getByText("This stays private.")).toBeTruthy();
  });
});

describe("invitation claim request", () => {
  it("does not send a membership day", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBe("{}");
      return new Response(JSON.stringify({ ok: true, show: false }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = await requestCustomerVoiceInvitation();
    const second = await requestCustomerVoiceInvitation();
    expect(first).toEqual({ show: false });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
