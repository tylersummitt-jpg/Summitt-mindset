"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { VrIconInfo } from "@/components/VictoryRoomIcons";
import { PROUD_MOMENT_STAT_QUOTE } from "@/lib/v2-victory-room-display";

const SLOT_ID = "victory-room-info-slot";

export function VictoryRoomInfoButton() {
  const [open, setOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    setSlot(document.getElementById(SLOT_ID));
  }, []);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const panel = open ? (
    <div
      ref={panelRef}
      id={panelId}
      role="region"
      tabIndex={-1}
      aria-label="About the Victory Room"
      className="mt-3 rounded-2xl border border-white/10 bg-[#162131] p-4 text-base leading-relaxed text-stone-200 outline-none"
    >
      <p>“{PROUD_MOMENT_STAT_QUOTE}” — Pat Summitt</p>
      <p className="mt-3">
        Victory Room is your personal stack of evidence for who you&apos;re becoming.
      </p>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#FF892E]/60 text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label="About the Victory Room"
        onClick={() => setOpen((current) => !current)}
      >
        <VrIconInfo className="h-5 w-5" />
      </button>
      {slot && panel ? createPortal(panel, slot) : null}
    </>
  );
}

export const VICTORY_ROOM_INFO_SLOT_ID = SLOT_ID;
