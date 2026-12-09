"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { CopyBusinessReportButton } from "@/app/admin/copy-business-report-button";
import {
  displayedReportMatchesGeneration,
  retentionReportControl,
  SAVED_REPORT_LOAD_TIMEOUT_MS,
} from "@/lib/retention-report";

const buttonClass =
  "rounded border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 hover:bg-gray-50 disabled:cursor-not-allowed disabled:text-gray-400";

export function RetentionReportActions({
  busy,
  report,
  displayedCalculatedAt,
}: {
  busy: boolean;
  report: string;
  displayedCalculatedAt: string | null;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [awaiting, setAwaiting] = useState<string | null>(null);
  const [loadStartedAtMs, setLoadStartedAtMs] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const control = retentionReportControl({
    pending,
    serverBusy: busy,
    awaitingCalculatedAt: awaiting,
    displayedCalculatedAt,
    loadStartedAtMs,
    nowMs: Date.now(),
  });

  useEffect(() => {
    if (!awaiting || loadStartedAtMs == null) return;
    if (displayedReportMatchesGeneration(awaiting, displayedCalculatedAt)) {
      setAwaiting(null);
      setLoadStartedAtMs(null);
      return;
    }
    const remaining = loadStartedAtMs + SAVED_REPORT_LOAD_TIMEOUT_MS - Date.now();
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setTick((value) => value + 1), remaining);
    return () => window.clearTimeout(timer);
  }, [awaiting, displayedCalculatedAt, loadStartedAtMs, tick]);

  function reloadSavedReport() {
    const started = Date.now();
    setLoadStartedAtMs(started);
    setTick((value) => value + 1);
    router.refresh();
  }

  return (
    <>
      <button
        type="button"
        disabled={!control.canGenerate}
        className={buttonClass}
        onClick={() => {
          setPending(true);
          setAwaiting(null);
          setLoadStartedAtMs(null);
          setFailure(null);
          void fetch("/api/admin/retention-report", { method: "POST" })
            .then(async (response) => {
              const body = (await response.json().catch(() => null)) as
                | { ok?: boolean; error?: string; calculatedAt?: string }
                | null;
              if (!response.ok || body?.ok !== true || !body.calculatedAt) {
                setAwaiting(null);
                setLoadStartedAtMs(null);
                setFailure(body?.error ?? "Generation failed. The last saved report was not replaced.");
                return;
              }
              setAwaiting(body.calculatedAt);
              setLoadStartedAtMs(Date.now());
              setFailure(null);
              router.refresh();
            })
            .catch(() => {
              setAwaiting(null);
              setLoadStartedAtMs(null);
              setFailure("Generation failed. The last saved report was not replaced.");
            })
            .finally(() => {
              setPending(false);
            });
        }}
      >
        {control.generateLabel}
      </button>
      {control.canReloadSaved ? (
        <button type="button" className={buttonClass} onClick={reloadSavedReport}>
          Reload saved report
        </button>
      ) : null}
      <CopyBusinessReportButton
        report={report}
        label="Copy Complete Facts Report"
        disabled={!control.canCopy}
      />
      {control.message ? <p className="text-sm text-gray-700">{control.message}</p> : null}
      {failure ? <p className="text-sm text-gray-700">{failure}</p> : null}
      <p className="text-sm text-gray-600">
        Copies the retention facts already on this page. It does not calculate a second report.
      </p>
    </>
  );
}
