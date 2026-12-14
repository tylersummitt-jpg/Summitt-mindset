import Link from "next/link";
import { loadPublicStories } from "@/lib/customer-voice/public-stories.server";
import type { PublicStory } from "@/lib/customer-voice/public-stories";

export function PublicStoryCards({ stories }: { stories: PublicStory[] }) {
  if (stories.length === 0) return null;
  return (
    <div className="mt-8 grid gap-6 md:grid-cols-2">
      {stories.map((story) => (
        <figure
          key={story.id}
          className="min-w-0 rounded-2xl border border-slate-200 bg-slate-50 p-5 sm:p-6"
        >
          <blockquote>
            <p className="break-words text-lg font-semibold leading-relaxed text-slate-950 sm:text-xl">
              {story.quote}
            </p>
          </blockquote>
          <figcaption className="mt-4 text-lg text-slate-950">
            <span className="font-bold">{story.attribution}</span>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}

/** Homepage link and a short set of authorized stories. A failed read leaves the page intact. */
export async function HomepageAuthorizedStories() {
  const loaded = await loadPublicStories(2);
  const stories = loaded.ok ? loaded.stories : [];
  return (
    <section className="border-b border-gray-100 bg-white px-4 pb-12 sm:px-6 sm:pb-16">
      <div className="mx-auto min-w-0 max-w-5xl break-words">
        <PublicStoryCards stories={stories} />
        <p className={`${stories.length > 0 ? "mt-6" : ""} text-lg text-slate-800`}>
          <Link href="/stories" className="font-semibold text-slate-950 underline underline-offset-4">
            Read member stories
          </Link>
        </p>
      </div>
    </section>
  );
}
