import type { SummittMindsetPlatform } from "@/lib/native-app/platform";
import { detectSummittMindsetPlatform } from "@/lib/native-app/platform";
import type { RetainedGoalWinPresence } from "@/lib/v2-win-public-read";

export const WIDGET_INSTALL_GUIDE_ID = "widget-install-guide";

export const SUMMITT_MINDSET_APP_STORE_URL =
  "https://apps.apple.com/us/app/summitt-mindset/id6795223891" as const;

export const SUMMITT_MINDSET_PLAY_STORE_URL =
  "https://play.google.com/store/apps/details?id=com.summittmindset.app" as const;

export type WidgetInstallGuideAudience =
  | "native-ios"
  | "native-android"
  | "browser-iphone"
  | "browser-android";

export function resolveWidgetInstallGuideAudience(
  nativePlatform: SummittMindsetPlatform,
  userAgent: string | null | undefined
): WidgetInstallGuideAudience | null {
  if (nativePlatform === "ios") return "native-ios";
  if (nativePlatform === "android") return "native-android";
  if (typeof userAgent !== "string" || userAgent.length === 0) return null;
  const detected = detectSummittMindsetPlatform(userAgent);
  if (detected === "ios") return "native-ios";
  if (detected === "android") return "native-android";
  const iphone = userAgent.includes("iPhone");
  const androidPhone = userAgent.includes("Android") && userAgent.includes("Mobile");
  if (iphone && androidPhone) return null;
  if (iphone) return "browser-iphone";
  if (androidPhone) return "browser-android";
  return null;
}

export function shouldShowFirstWinWidgetReminder(args: {
  retainedGoalWins: RetainedGoalWinPresence | null;
  activeGoalWins: number | null | undefined;
}): boolean {
  return args.retainedGoalWins === "one" && args.activeGoalWins === 1;
}

const summaryClass =
  "flex min-h-14 cursor-pointer list-none items-center gap-3 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D] [&::-webkit-details-marker]:hidden";

function GuideSteps({ audience }: { audience: WidgetInstallGuideAudience }) {
  if (audience === "native-ios") {
    return (
      <ol className="mt-3 list-decimal space-y-2 pl-5 text-base leading-relaxed text-stone-300">
        <li>Touch and hold the Home Screen.</li>
        <li>Tap Edit, then Add Widget.</li>
        <li>Search Summitt Mindset.</li>
        <li>Choose medium or large and add it.</li>
      </ol>
    );
  }
  if (audience === "native-android") {
    return (
      <ol className="mt-3 list-decimal space-y-2 pl-5 text-base leading-relaxed text-stone-300">
        <li>Touch and hold an empty area of the Home Screen.</li>
        <li>Tap Widgets.</li>
        <li>Find Summitt Mindset.</li>
        <li>Add the widget to the Home Screen.</li>
      </ol>
    );
  }
  const storeHref =
    audience === "browser-iphone" ? SUMMITT_MINDSET_APP_STORE_URL : SUMMITT_MINDSET_PLAY_STORE_URL;
  const storeLabel =
    audience === "browser-iphone" ? "Get or update the iPhone app" : "Get or update the Android app";
  return (
    <div className="mt-3 space-y-3 text-base leading-relaxed text-stone-300">
      <p>
        <a
          href={storeHref}
          className="inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#162131]"
        >
          {storeLabel}
        </a>
      </p>
      <p>Open the Summitt Mindset app, sign in, then add the widget from the Home Screen.</p>
      <p>A Home Screen shortcut to the website is not the Summitt Mindset widget.</p>
    </div>
  );
}

export function VictoryRoomWidgetInstallGuide({
  audience,
}: {
  audience: WidgetInstallGuideAudience | null;
}) {
  if (!audience) return null;
  return (
    <details
      id={WIDGET_INSTALL_GUIDE_ID}
      className="overflow-hidden rounded-2xl border border-white/10 bg-[#162131]"
    >
      <summary className={summaryClass}>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-bold text-white">
            Your goals. Right on your Home Screen.
          </span>
          <span className="block text-sm text-stone-400">Add the Summitt Mindset widget.</span>
        </span>
      </summary>
      <div className="border-t border-white/10 px-4 py-4">
        <GuideSteps audience={audience} />
        <p className="mt-3 text-sm leading-relaxed text-stone-400">
          If the widget is missing, update Summitt Mindset, then add it. You add the widget yourself.
        </p>
      </div>
    </details>
  );
}

export function VictoryRoomFirstWinWidgetReminder({
  audience,
}: {
  audience: WidgetInstallGuideAudience | null;
}) {
  if (!audience) return null;
  return (
    <section className="mb-5 rounded-2xl border border-white/10 bg-[#162131] px-4 py-4 sm:mb-6">
      <p className="text-base leading-relaxed text-stone-200">
        Nice work! Keep that momentum going with your Home Screen widget.
      </p>
      <a
        href={`#${WIDGET_INSTALL_GUIDE_ID}`}
        className="mt-2 inline-flex min-h-11 items-center text-base font-bold text-[#FF892E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FF892E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0C121D]"
      >
        How to add the widget
      </a>
    </section>
  );
}
