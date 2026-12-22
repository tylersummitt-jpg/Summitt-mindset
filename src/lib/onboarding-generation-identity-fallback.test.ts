import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { buildDeterministicIdentityOptions } from "@/lib/onboarding-identity-templates";

vi.mock("server-only", () => ({}));

const chatCreateMock = vi.hoisted(() => vi.fn());
vi.mock("openai", () => ({
  default: class OpenAI {
    chat = { completions: { create: chatCreateMock } };
  },
}));

vi.mock("@/lib/ai-safety", () => ({
  PAT_BRAND_SAFETY_RULES: "rules",
  assertTextSafeForBrand: vi.fn().mockResolvedValue({ ok: true }),
  sanitizeModelOutput: vi.fn(),
}));

describe("generateIdentityOptions server fallback", () => {
  const originalApiKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    vi.resetModules();
    chatCreateMock.mockReset();
    process.env.OPENAI_API_KEY = "sk-test";
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
  });

  it("returns deterministic options when OpenAI throws", async () => {
    chatCreateMock.mockRejectedValue(new Error("OpenAI unavailable"));

    const { generateIdentityOptions } = await import("@/lib/onboarding-generation");
    const ctx = {
      preferredName: "Alex",
      ingredientIds: ["dad", "discipline"],
    };
    const result = await generateIdentityOptions(ctx);
    const expected = buildDeterministicIdentityOptions(ctx);

    expect(result.length).toBeGreaterThan(0);
    expect(result).toEqual(expected);
  });

  it("returns deterministic options when OpenAI API key is missing", async () => {
    delete process.env.OPENAI_API_KEY;

    const { generateIdentityOptions } = await import("@/lib/onboarding-generation");
    const ctx = {
      preferredName: "Alex",
      ingredientIds: ["dad", "husband", "discipline"],
    };
    const result = await generateIdentityOptions(ctx);
    const expected = buildDeterministicIdentityOptions(ctx);

    expect(result.length).toBeGreaterThan(0);
    expect(result).toEqual(expected);
    expect(chatCreateMock).not.toHaveBeenCalled();
  });

  it("aborts a hung OpenAI call at the onboarding deadline and returns the fallback", async () => {
    chatCreateMock.mockImplementation(
      (_body: unknown, options?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        })
    );
    const { generateIdentityOptionsDetailed } = await import("@/lib/onboarding-generation");
    const ctx = {
      preferredName: "Alex",
      ingredientIds: ["dad", "discipline"] as Array<"dad" | "discipline">,
    };
    const result = await generateIdentityOptionsDetailed(ctx, { deadlineMs: 20 });
    expect(result.source).toBe("fallback");
    expect(result.options).toEqual(buildDeterministicIdentityOptions(ctx));
  });
});
