import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const rpc = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase-server", () => ({
  supabaseServer: { rpc },
}));

import { recordRetentionInstrumentEvent } from "@/lib/retention-instrument-write";

const SQL = readFileSync(
  join(process.cwd(), "supabase/manual/h2_sms_delivery_evidence_candidate.sql"),
  "utf8"
);

function fenced(name: string): string {
  const start = SQL.indexOf(`FUNCTION public.${name}`);
  const end = SQL.indexOf(`COMMENT ON FUNCTION public.${name}`);
  return SQL.slice(start, end);
}

describe("retention analytics fence", () => {
  const insert = fenced("retention_record_member_event");
  const keys = fenced("retention_member_event_keys");

  it("keeps the deletion fence and the insert in one bounded transaction", () => {
    const lock = insert.indexOf("sms_scheduled_member_deletion_lock_shared");
    const blocked = insert.indexOf("sms_account_deletion_member_blocked");
    const write = insert.indexOf("INSERT INTO public.v2_event");
    expect(insert.indexOf("lock_timeout', '75ms'")).toBeGreaterThan(-1);
    expect(insert.indexOf("statement_timeout', '250ms'")).toBeGreaterThan(-1);
    expect(insert).toContain("SET lock_timeout = '75ms'");
    expect(insert).toContain("SET statement_timeout = '250ms'");
    expect(lock).toBeGreaterThan(-1);
    expect(blocked).toBeGreaterThan(lock);
    expect(write).toBeGreaterThan(blocked);
    expect(insert).toContain("coalesce(public.sms_account_deletion_member_blocked(v_clerk), true)");
    expect(insert).toContain("ON CONFLICT (idempotency_key) DO NOTHING");
    expect(insert).toContain("RETURN 'blocked'");
    expect(insert).toContain("RETURN 'duplicate'");
    expect(insert).not.toContain("DELETE FROM public.account_deletion_requests");
    expect(insert).not.toContain("DELETE FROM public.v2_event");
    expect(SQL).toContain("REVOKE ALL ON FUNCTION public.retention_record_member_event");
    expect(SQL).toContain("FROM PUBLIC, anon, authenticated");
    expect(SQL).toContain("GRANT EXECUTE ON FUNCTION public.retention_record_member_event");
    expect(SQL).toContain("TO service_role");
    expect(keys).toContain("statement_timeout', '150ms'");
    expect(keys).toContain("SET statement_timeout = '150ms'");
    expect(SQL).toContain("NOTIFY pgrst, 'reload schema'");
    expect(keys).not.toContain("INSERT INTO");
  });

  it("keeps delivery evidence independent of send status", () => {
    expect(SQL).toContain("ADD COLUMN IF NOT EXISTS delivery_state text");
    expect(SQL).toContain("ADD COLUMN IF NOT EXISTS delivery_updated_at timestamptz");
    expect(SQL).toContain("ADD COLUMN IF NOT EXISTS delivery_error_code text");
    expect(SQL).toContain("sms_send_events_message_sid_lookup_idx");
    expect(SQL).toContain("WHERE message_sid IS NOT NULL");
    expect(SQL).not.toContain("UNIQUE");
    expect(SQL).toContain("SET lock_timeout = '3s'");
    expect(SQL).toContain("SET statement_timeout = '30s'");
    const index = SQL.slice(SQL.indexOf("CREATE INDEX IF NOT EXISTS sms_send_events_message_sid_lookup_idx"));
    expect(index.slice(0, 180)).not.toContain("UNIQUE");
    expect(index.slice(0, 180)).not.toContain("CONCURRENTLY");
  });

  beforeEach(() => {
    rpc.mockReset();
  });

  it("treats a blocked member and a duplicate key as non-events", async () => {
    rpc.mockImplementation((fn: string) => {
      const promise = Promise.resolve({
        data: fn === "retention_record_member_event" ? "blocked" : [],
        error: null,
      });
      return Object.assign(promise, { abortSignal() { return this; } });
    });
    await expect(recordRetentionInstrumentEvent({
      clerkUserId: "user_done",
      eventType: "lesson_completed",
      idempotencyKey: "lesson_completed:user_done:lesson:1",
      occurredAt: "2026-12-09T15:00:00.000Z",
      payload: { lesson_id: "lesson" },
    })).resolves.toBe("skipped");

    rpc.mockImplementation(() => {
      const promise = Promise.resolve({ data: "duplicate", error: null });
      return Object.assign(promise, { abortSignal() { return this; } });
    });
    await expect(recordRetentionInstrumentEvent({
      clerkUserId: "user_done",
      eventType: "lesson_completed",
      idempotencyKey: "lesson_completed:user_done:lesson:1",
      occurredAt: "2026-12-09T15:00:00.000Z",
      payload: { lesson_id: "lesson" },
    })).resolves.toBe("duplicate");
  });

  it("stops waiting when the analytics request does not finish", async () => {
    rpc.mockImplementation(() => {
      let rejectPromise: ((error: Error) => void) | undefined;
      const promise = new Promise((resolve, reject) => {
        rejectPromise = reject;
      });
      return Object.assign(promise, {
        abortSignal(signal: AbortSignal) {
          signal.addEventListener("abort", () => {
            rejectPromise?.(new DOMException("The operation was aborted", "AbortError"));
          });
          return this;
        },
      });
    });
    await expect(recordRetentionInstrumentEvent({
      clerkUserId: "user_slow",
      eventType: "lesson_completed",
      idempotencyKey: "lesson_completed:user_slow:lesson:1",
      occurredAt: "2026-12-09T15:00:00.000Z",
      payload: { lesson_id: "lesson" },
    })).resolves.toBe("failed");
  });
});
