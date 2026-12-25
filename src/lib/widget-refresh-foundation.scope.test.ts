import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const FILES = [
  "src/lib/widget-installations.ts",
  "src/lib/widget-change-detector.ts",
  "src/lib/widget-refresh-claims.ts",
  "src/lib/widget-refresh-worker.ts",
  "src/lib/widget-apns.ts",
  "src/lib/widget-fcm.ts",
  "src/app/api/cron/widget-refresh/route.ts",
  "src/app/api/v2/widget/installations/route.ts",
  "supabase/migrations/20261222153000_widget_refresh_foundation.sql",
];

describe("widget refresh foundation scope", () => {
  it("does not modify Goal Win writers, SMS delivery, OpenAI, or cron registration", () => {
    const vercel = readFileSync(join(process.cwd(), "vercel.json"), "utf8");
    expect(vercel).not.toContain("widget-change-detector");
    expect(vercel).not.toContain("widget-refresh");

    for (const file of FILES) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      expect(text).not.toContain("openai");
      expect(text).not.toContain("v2_set_goal_day_completion");
      expect(text).not.toContain("tto_claim_scheduled_generation");
    }

    const dayCompletion = readFileSync(
      join(process.cwd(), "src/app/api/v2/goals/day-completion/route.ts"),
      "utf8"
    );
    expect(dayCompletion).toContain("setGoalDayCompletion");
    expect(dayCompletion).not.toContain("widget_");
  });

  it("keeps source-level W8F corrections visible without treating them as runtime database tests", () => {
    const migration = readFileSync(
      join(process.cwd(), "supabase/migrations/20261222153000_widget_refresh_foundation.sql"),
      "utf8"
    );
    const route = readFileSync(
      join(process.cwd(), "src/app/api/v2/widget/installations/route.ts"),
      "utf8"
    );
    expect(migration).toContain("clerk_user_id text NULL");
    expect(migration).toContain("widget_installations_unbound_chk");
    expect(migration).toContain("RAISE EXCEPTION 'widget_detector_fenced'");
    expect(route).toContain('parsed.value.operation === "register"');
    expect(route).toContain("currentUser()");
    expect(route).not.toContain("if (parsed.value.operation !== \"register\") {\n    let user");
  });
});
