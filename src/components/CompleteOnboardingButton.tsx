"use client";

export default function CompleteOnboardingButton() {
  return (
    <div className="space-y-4">
      <a
        href="/film-room"
        className="block w-full rounded-xl px-6 py-4 text-lg font-semibold text-white transition focus:outline-none focus:ring-2 focus:ring-[var(--ring)] focus:ring-offset-2 focus:ring-offset-white bg-[var(--brand)] hover:opacity-90"
      >
        Enter the Film Room
      </a>
    </div>
  );
}
