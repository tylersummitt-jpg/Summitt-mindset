import { describe, expect, it } from "vitest";
import {
  classifyLifetimeEmbeddingFailure,
  memberMemoryUpsertDisposition,
} from "@/lib/lifetime-memory";

describe("lifetime embedding failure classification", () => {
  it("classifies an aborted wait as a timeout", () => {
    const signal = AbortSignal.abort();
    expect(classifyLifetimeEmbeddingFailure(new Error("The operation was aborted"), signal)).toBe(
      "embedding_timeout"
    );
  });

  it("classifies timeout-named client errors as timeouts", () => {
    const timeout = new Error("request timed out");
    timeout.name = "APIConnectionTimeoutError";
    const abort = new Error("aborted");
    abort.name = "APIUserAbortError";
    expect(classifyLifetimeEmbeddingFailure(timeout)).toBe("embedding_timeout");
    expect(classifyLifetimeEmbeddingFailure(abort)).toBe("embedding_timeout");
  });

  it("classifies an ordinary provider failure as unavailable", () => {
    const failure = new Error("503");
    failure.name = "APIError";
    expect(classifyLifetimeEmbeddingFailure(failure)).toBe("embedding_unavailable");
  });

  it("classifies a rate limit as unavailable without treating it as success", () => {
    expect(classifyLifetimeEmbeddingFailure({ status: 429, name: "RateLimitError" })).toBe(
      "embedding_unavailable"
    );
  });
});

describe("member memory upsert disposition", () => {
  it("does not count an excluded row as an active index", () => {
    expect(memberMemoryUpsertDisposition("excluded")).toBe("skipped");
    expect(memberMemoryUpsertDisposition("missing")).toBe("skipped");
    expect(memberMemoryUpsertDisposition("not_eligible")).toBe("skipped");
    expect(memberMemoryUpsertDisposition("indexed")).toBe("indexed");
    expect(memberMemoryUpsertDisposition("blocked")).toBe("blocked");
    expect(memberMemoryUpsertDisposition("anything-else")).toBe("failed");
  });
});
