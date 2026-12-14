import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loadMock = vi.fn();
vi.mock("@/lib/customer-voice/public-stories.server", () => ({
  loadPublicStories: (...args: unknown[]) => loadMock(...args),
}));
vi.mock("@clerk/nextjs/server", () => ({
  currentUser: async () => null,
}));
vi.mock("@/lib/native-app/is-native-summitt-mindset-app-request", () => ({
  isNativeSummittMindsetAppRequest: async () => false,
}));

import StoriesPage from "./page";

function story(id: string) {
  return { id, quote: `Quote ${id}`, attribution: `Name ${id}` };
}

describe("stories page pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("links to the next page of eligible stories", async () => {
    loadMock.mockResolvedValue({
      ok: true,
      hasMore: true,
      stories: Array.from({ length: 24 }, (_, index) => story(String(index + 1))),
    });
    const html = renderToStaticMarkup(
      await StoriesPage({ searchParams: Promise.resolve({}) })
    );
    expect(loadMock).toHaveBeenCalledWith(24, 0);
    expect(html).toContain("Quote 1");
    expect(html).toContain('href="/stories?page=2"');
    expect(html).toContain('rel="next"');
    expect(html).not.toContain('rel="prev"');
  });

  it("links back from a later page that holds story 25", async () => {
    loadMock.mockResolvedValue({
      ok: true,
      hasMore: false,
      stories: [story("25")],
    });
    const html = renderToStaticMarkup(
      await StoriesPage({ searchParams: Promise.resolve({ page: "2" }) })
    );
    expect(loadMock).toHaveBeenCalledWith(24, 24);
    expect(html).toContain("Quote 25");
    expect(html).toContain('href="/stories"');
    expect(html).toContain('rel="prev"');
    expect(html).not.toContain('rel="next"');
  });
});
