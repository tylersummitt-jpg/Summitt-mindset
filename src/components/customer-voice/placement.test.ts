import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

describe("customer voice placement", () => {
  it("mounts one invitation under the Victory Room heading and above the existing card", () => {
    const page = read("src/app/dashboard/victory-room/page.tsx");
    const heading = page.indexOf(">Victory Room<");
    const invite = page.indexOf("<CustomerVoiceInvitation />");
    const top = page.indexOf("<VictoryRoomTopCard");
    expect(heading).toBeGreaterThan(-1);
    expect(invite).toBeGreaterThan(heading);
    expect(top).toBeGreaterThan(invite);
    expect(page).not.toContain("claim_customer_voice_invitation");
    expect(page).not.toContain("currentDay");
    expect(page.match(/<h1\b/g)).toHaveLength(1);
  });

  it("adds the account section without moving delete account", () => {
    const account = read("src/app/user/[[...user]]/user-account-client.tsx");
    const help = account.indexOf("Help us improve");
    const membership = account.indexOf('title="Membership"');
    const danger = account.indexOf("account-danger-zone-slot");
    expect(help).toBeGreaterThan(-1);
    expect(membership).toBeGreaterThan(help);
    expect(danger).toBeGreaterThan(membership);
    expect(account).toContain("Text STOP to stop text messages");
  });

  it("keeps story ownership on the signed-in member", () => {
    const stories = read("src/app/api/customer-voice/stories/route.ts");
    expect(stories).toContain('.eq("clerk_user_id", userId)');
    expect(stories).toContain("row.clerk_user_id === userId");
  });
});
