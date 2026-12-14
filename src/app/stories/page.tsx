import Link from "next/link";
import type { Metadata } from "next";
import { currentUser } from "@clerk/nextjs/server";
import { PublicStoryCards } from "@/components/public-member-story-cards";
import { loadPublicStories } from "@/lib/customer-voice/public-stories.server";
import {
  PUBLIC_STORIES_MAX_PAGE,
  PUBLIC_STORIES_PAGE_SIZE,
  publicStoryOffset,
  publicStoryPage,
} from "@/lib/customer-voice/public-stories";
import { isNativeSummittMindsetAppRequest } from "@/lib/native-app/is-native-summitt-mindset-app-request";
import {
  marketingAcquisitionHref,
  marketingTrialCtaLabel,
} from "@/lib/native-app/native-safe-marketing-cta";

export const dynamic = "force-dynamic";

const STORIES_URL = "https://summittmindset.com/stories";
const TITLE = "Member Stories | Summitt Mindset";
const DESCRIPTION =
  "Stories from Summitt Mindset members who chose to share their progress. Daily accountability inspired by Pat Summitt.";

type StoriesSearch = Record<string, string | string[] | undefined>;

type PageProps = {
  searchParams?: Promise<StoriesSearch>;
};

function storiesHref(page: number): string {
  return page <= 1 ? "/stories" : `/stories?page=${page}`;
}

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const resolved = searchParams ? await searchParams : {};
  const page = publicStoryPage(resolved.page);
  const canonical = page === 1 ? STORIES_URL : `${STORIES_URL}?page=${page}`;
  return {
    title: { absolute: TITLE },
    description: DESCRIPTION,
    alternates: { canonical },
    openGraph: {
      type: "website",
      url: canonical,
      siteName: "Summitt Mindset",
      title: TITLE,
      description: DESCRIPTION,
    },
    twitter: {
      card: "summary_large_image",
      title: TITLE,
      description: "Stories from Summitt Mindset members who chose to share their progress.",
    },
  };
}

export default async function StoriesPage({ searchParams }: PageProps) {
  const resolved = searchParams ? await searchParams : {};
  const page = publicStoryPage(resolved.page);
  const [loaded, user, isNativeApp] = await Promise.all([
    loadPublicStories(PUBLIC_STORIES_PAGE_SIZE, publicStoryOffset(page)),
    currentUser(),
    isNativeSummittMindsetAppRequest(),
  ]);
  const stories = loaded.ok ? loaded.stories : [];
  const hasMore = loaded.ok && loaded.hasMore && page < PUBLIC_STORIES_MAX_PAGE;
  const href = marketingAcquisitionHref({
    isNativeApp,
    isSignedIn: Boolean(user),
  });

  return (
    <main className="min-h-screen bg-white">
      <section className="border-b border-gray-100 px-4 py-12 sm:px-6 sm:py-16">
        <div className="mx-auto min-w-0 max-w-5xl break-words">
          <h1 className="text-3xl font-bold leading-tight tracking-tight text-slate-950 sm:text-4xl">
            Real People. Real Progress.
          </h1>
          <p className="mt-4 max-w-3xl text-lg leading-relaxed text-slate-800 sm:text-xl">
            Discover how Summitt Mindset members are building lives they&apos;re proud of.
          </p>
          <p className="mt-4 max-w-3xl text-lg leading-relaxed text-slate-800">
            Summitt Mindset is daily accountability, created by Pat Summitt&apos;s family, for people
            who want to follow through on what matters to them.
          </p>
          <p className="mt-4 max-w-3xl text-base leading-relaxed text-slate-700">
            These are stories members chose to share. They are reviewed before they appear here.
            They do not describe every member&apos;s experience.
          </p>
          {loaded.ok ? <PublicStoryCards stories={stories} /> : null}
          {loaded.ok && stories.length === 0 && page === 1 ? (
            <p className="mt-8 text-lg text-slate-800">
              Member stories will appear here after a member authorizes website use and the story is approved.
            </p>
          ) : null}
          {loaded.ok && stories.length === 0 && page > 1 ? (
            <p className="mt-8 text-lg text-slate-800">There are no more stories on this page.</p>
          ) : null}
          {page > 1 || hasMore ? (
            <nav aria-label="Member story pages" className="mt-8 flex flex-wrap gap-6 text-lg">
              {page > 1 ? (
                <Link
                  href={storiesHref(page - 1)}
                  rel="prev"
                  className="font-semibold text-slate-950 underline underline-offset-4"
                >
                  Previous
                </Link>
              ) : null}
              {hasMore ? (
                <Link
                  href={storiesHref(page + 1)}
                  rel="next"
                  className="font-semibold text-slate-950 underline underline-offset-4"
                >
                  Next
                </Link>
              ) : null}
            </nav>
          ) : null}
          <div className="mt-8">
            <Link
              href={href}
              className="inline-flex min-h-12 items-center justify-center rounded-xl bg-[var(--brand)] px-6 py-3 text-base font-semibold !text-[#111827]"
            >
              {marketingTrialCtaLabel(isNativeApp)}
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}
