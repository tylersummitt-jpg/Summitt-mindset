"use client";

import { useState } from "react";

export function CopyBusinessReportButton({
  report,
  label = "Copy Business Report",
  disabled = false,
}: {
  report: string;
  label?: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      type="button"
      disabled={disabled}
      className="rounded border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-900 hover:bg-gray-50 disabled:cursor-not-allowed disabled:text-gray-400"
      onClick={() => {
        if (disabled) return;
        void navigator.clipboard.writeText(report).then(() => {
          setCopied(true);
        });
      }}
    >
      {copied && !disabled ? "Copied" : label}
    </button>
  );
}
