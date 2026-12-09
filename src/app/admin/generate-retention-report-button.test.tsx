/** @vitest-environment jsdom */

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RetentionReportActions } from "@/app/admin/generate-retention-report-button";
import { SAVED_REPORT_LOAD_TIMEOUT_MS } from "@/lib/retention-report";

const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

function button(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

const PRIOR = "2026-12-01T15:00:00.000Z";
const SAVED = "2026-12-09T15:00:00.000Z";
const NEWER = "2026-12-09T15:01:00.000Z";

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  refresh.mockReset();
});

describe("retention report generate and copy recovery", () => {
  it("keeps copy off until the saved timestamp is on the page", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, calculatedAt: SAVED }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(
      <RetentionReportActions busy={false} report="previous facts" displayedCalculatedAt={PRIOR} />
    );

    fireEvent.click(button("Generate Report"));
    expect(await screen.findByRole("button", { name: "Loading saved report" })).toBeTruthy();
    expect(button("Loading saved report").disabled).toBe(true);
    expect(button("Copy Complete Facts Report").disabled).toBe(true);
    expect(screen.getByText(/This page is loading it/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Reload saved report" })).toBeNull();

    view.rerender(
      <RetentionReportActions busy={false} report="saved facts" displayedCalculatedAt={SAVED} />
    );
    expect(await screen.findByRole("button", { name: "Generate Report" })).toBeTruthy();
    expect(button("Generate Report").disabled).toBe(false);
    expect(button("Copy Complete Facts Report").disabled).toBe(false);
    expect(screen.queryByText(/previous report is not copied/)).toBeNull();
  });

  it("offers one reload after the wait and does not generate again", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, calculatedAt: SAVED }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <RetentionReportActions busy={false} report="previous facts" displayedCalculatedAt={PRIOR} />
    );

    fireEvent.click(button("Generate Report"));
    await vi.waitFor(() => {
      expect(button("Loading saved report").disabled).toBe(true);
    });

    await vi.advanceTimersByTimeAsync(SAVED_REPORT_LOAD_TIMEOUT_MS);
    expect(screen.getByText(/this page has not updated/)).toBeTruthy();
    expect(button("Copy Complete Facts Report").disabled).toBe(true);
    expect(button("Generate Report").disabled).toBe(false);

    fireEvent.click(button("Reload saved report"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(button("Loading saved report").disabled).toBe(true);
  });

  it("recovers when the saved report arrives after the wait", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, calculatedAt: SAVED }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(
      <RetentionReportActions busy={false} report="previous facts" displayedCalculatedAt={PRIOR} />
    );
    fireEvent.click(button("Generate Report"));
    await vi.waitFor(() => {
      expect(button("Loading saved report").disabled).toBe(true);
    });
    await vi.advanceTimersByTimeAsync(SAVED_REPORT_LOAD_TIMEOUT_MS);
    expect(screen.getByRole("button", { name: "Reload saved report" })).toBeTruthy();

    view.rerender(
      <RetentionReportActions busy={false} report="saved facts" displayedCalculatedAt={SAVED} />
    );
    await vi.waitFor(() => {
      expect(button("Copy Complete Facts Report").disabled).toBe(false);
    });
    expect(screen.queryByRole("button", { name: "Reload saved report" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts a newer report from another session without another generation", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, calculatedAt: SAVED }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(
      <RetentionReportActions busy={false} report="previous facts" displayedCalculatedAt={PRIOR} />
    );
    fireEvent.click(button("Generate Report"));
    expect(await screen.findByRole("button", { name: "Loading saved report" })).toBeTruthy();
    expect(button("Loading saved report").disabled).toBe(true);

    view.rerender(
      <RetentionReportActions busy={false} report="newer facts" displayedCalculatedAt={NEWER} />
    );
    expect(button("Copy Complete Facts Report").disabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous report available when generation fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: false, error: "Generation failed. The last saved report was not replaced." }, false));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <RetentionReportActions busy={false} report="previous facts" displayedCalculatedAt={PRIOR} />
    );
    fireEvent.click(button("Generate Report"));
    expect(await screen.findByText(/last saved report was not replaced/)).toBeTruthy();
    expect(button("Generate Report").disabled).toBe(false);
    expect(button("Copy Complete Facts Report").disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Reload saved report" })).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
