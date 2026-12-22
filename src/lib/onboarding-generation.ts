import "server-only";

import OpenAI from "openai";
import {
  PAT_BRAND_SAFETY_RULES,
  assertTextSafeForBrand,
  sanitizeModelOutput,
} from "@/lib/ai-safety";
import {
  buildDeterministicIdentityOptions,
  buildIdentityGenerationPromptBlock,
  type IdentityGenerationContext,
} from "@/lib/onboarding-identity-templates";
import {
  buildRecommendedGoalsForArea,
  getGoalAreaLabel,
  type GoalAreaId,
} from "@/lib/onboarding-goal-templates";
import {
  formatGoalPersonalizationForPrompt,
  resolveGoalRelationshipTerms,
  type GoalPersonalizationInput,
} from "@/lib/onboarding-goal-personalization";
import { sanitizeGoalOptions } from "@/lib/onboarding-goal-quality";
import {
  ONBOARDING_GENERATION_ROUTE_MAX_DURATION_SECONDS,
  ONBOARDING_GENERATION_SERVER_DEADLINE_MS,
} from "@/lib/onboarding-generation-deadlines";

export {
  ONBOARDING_GENERATION_ROUTE_MAX_DURATION_SECONDS,
  ONBOARDING_GENERATION_SERVER_DEADLINE_MS,
};

function getOpenAIClient(): OpenAI | null {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey?.trim()) return null;
  return new OpenAI({ apiKey });
}

/** Onboarding routes opt in. Other callers keep the existing unbounded request. */
export type OnboardingGenerationSource = "model" | "fallback";

export type OnboardingGenerationDetailed<T> = {
  options: T;
  source: OnboardingGenerationSource;
  deadlineExceeded: boolean;
};

export class OnboardingGenerationUnavailableError extends Error {
  constructor() {
    super("generation_unavailable");
    this.name = "OnboardingGenerationUnavailableError";
  }
}

export type OnboardingGenerationRequest = {
  signal?: AbortSignal;
  /** When set, abort the OpenAI calls at this deadline and use a safe fallback. */
  deadlineMs?: number;
};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("generation_aborted");
    error.name = "AbortError";
    throw error;
  }
}

async function runBounded<T>(
  request: OnboardingGenerationRequest | undefined,
  work: (signal: AbortSignal | undefined) => Promise<T>
): Promise<{ value: T; deadlineExceeded: boolean }> {
  const parent = request?.signal;
  const deadlineMs = request?.deadlineMs;
  if (deadlineMs == null) return { value: await work(parent), deadlineExceeded: false };
  const controller = new AbortController();
  let deadlineExceeded = false;
  const onParentAbort = () => controller.abort();
  if (parent) {
    if (parent.aborted) controller.abort();
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    deadlineExceeded = true;
    controller.abort();
  }, deadlineMs);
  try {
    return { value: await work(controller.signal), deadlineExceeded };
  } catch (err) {
    if (deadlineExceeded) {
      const timeout = new Error("generation_deadline");
      timeout.name = "TimeoutError";
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", onParentAbort);
  }
}

function deadlineWasExceeded(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

export async function generateIdentityOptions(
  ctx: IdentityGenerationContext,
  request?: OnboardingGenerationRequest
): Promise<string[]> {
  const detailed = await generateIdentityOptionsDetailed(ctx, request);
  return detailed.options;
}

export async function generateIdentityOptionsDetailed(
  ctx: IdentityGenerationContext,
  request?: OnboardingGenerationRequest
): Promise<OnboardingGenerationDetailed<string[]>> {
  const fallback = buildDeterministicIdentityOptions(ctx);
  const openai = getOpenAIClient();
  if (!openai) {
    if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
    return { options: fallback, source: "fallback", deadlineExceeded: false };
  }

  const ingredientBlock = buildIdentityGenerationPromptBlock(ctx);

  const prompt = [
    "Generate 5 short identity anchor lines for onboarding.",
    "Each must start with one of: I am…, I am becoming…, I am building…, I am choosing to be…, I am working to become…",
    ingredientBlock,
    `Preferred name: ${ctx.preferredName}`,
    ctx.userWrittenWords
      ? `User draft identity words (refine, do not quote verbatim if weak): ${ctx.userWrittenWords}`
      : "",
    PAT_BRAND_SAFETY_RULES,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const bounded = await runBounded(request, async (signal) => {
      throwIfAborted(signal);
      const safe = await assertTextSafeForBrand(openai, prompt, signal);
      if (!safe.ok) return { options: fallback, source: "fallback" as const };
      throwIfAborted(signal);

      const completion = await openai.chat.completions.create(
        {
          model: "gpt-4o-mini",
          temperature: 0.7,
          messages: [
            { role: "system", content: prompt },
            {
              role: "user",
              content: "Return exactly 5 lines, one per line, no numbering.",
            },
          ],
        },
        signal ? { signal } : undefined
      );

      const raw = completion.choices[0]?.message?.content ?? "";
      const lines = raw
        .split("\n")
        .map((l) => l.replace(/^\d+[\).\s]+/, "").trim())
        .filter((l) => l.length >= 12 && /^i am/i.test(l));

      const sanitized: string[] = [];
      for (const line of lines) {
        throwIfAborted(signal);
        const out = await sanitizeModelOutput(openai, line, "", signal);
        if (out && out.length >= 12) sanitized.push(out);
      }

      if (sanitized.length >= 3) {
        return { options: sanitized.slice(0, 5), source: "model" as const };
      }
      if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
      return { options: fallback, source: "fallback" as const };
    });
    return { ...bounded.value, deadlineExceeded: bounded.deadlineExceeded };
  } catch (err) {
    if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
    console.error("[onboarding-generation] identity OpenAI failed", err);
    return { options: fallback, source: "fallback", deadlineExceeded: deadlineWasExceeded(err) };
  }
}

export async function generateGoalOptions(
  areaId: GoalAreaId,
  context: GoalPersonalizationInput = {},
  request?: OnboardingGenerationRequest
): Promise<{ title: string; behaviorStatement: string }[]> {
  const detailed = await generateGoalOptionsDetailed(areaId, context, request);
  return detailed.options;
}

export async function generateGoalOptionsDetailed(
  areaId: GoalAreaId,
  context: GoalPersonalizationInput = {},
  request?: OnboardingGenerationRequest
): Promise<OnboardingGenerationDetailed<{ title: string; behaviorStatement: string }[]>> {
  const identityAnchor = context.identityAnchor ?? "";
  const fallback = buildRecommendedGoalsForArea(areaId, context).map((goal) => ({
    title: goal.title,
    behaviorStatement: goal.behaviorStatement,
  }));

  const openai = getOpenAIClient();
  if (!openai) {
    if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
    return { options: fallback, source: "fallback", deadlineExceeded: false };
  }

  const areaLabel = getGoalAreaLabel(areaId);
  const relationshipTerms = formatGoalPersonalizationForPrompt(
    resolveGoalRelationshipTerms(context)
  );
  const prompt = [
    "Generate 5 daily accountability goals as JSON: {\"goals\":[{\"title\":\"...\",\"behaviorStatement\":\"...\"}]}",
    "Each behaviorStatement MUST start with \"I will\".",
    "Each goal must be checkable yes/no today or on a normal workday.",
    "Use concrete actions with a time, duration, count, or specific moment.",
    "Prefer daily or near-daily practice. Avoid weekly-only goals.",
    "Do NOT paste or paraphrase the full identity statement.",
    "Do NOT use filler like \"matches who I am becoming\".",
    "No My Why, purpose, life_desires, or vague self-improvement language.",
    "No sentence fragments. Use proper capitalization.",
    "Use the resolved relationship terms below when relevant.",
    "Avoid generic 'spouse or partner' when a specific partner term is provided.",
    "Do not include private names.",
    `Focus area: ${areaLabel}`,
    relationshipTerms,
    identityAnchor
      ? `Identity context for relevance only (do not quote verbatim): ${identityAnchor.slice(0, 160)}`
      : "",
    PAT_BRAND_SAFETY_RULES,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const bounded = await runBounded(request, async (signal) => {
      throwIfAborted(signal);
      const safe = await assertTextSafeForBrand(openai, prompt, signal);
      if (!safe.ok) return { options: fallback, source: "fallback" as const };
      throwIfAborted(signal);

      const completion = await openai.chat.completions.create(
        {
          model: "gpt-4o-mini",
          temperature: 0.6,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: prompt },
            { role: "user", content: '{"goals":[]}' },
          ],
        },
        signal ? { signal } : undefined
      );

      const raw = completion.choices[0]?.message?.content ?? "{}";
      const parsed = JSON.parse(raw) as { goals?: { title?: string; behaviorStatement?: string }[] };
      const goals = Array.isArray(parsed.goals) ? parsed.goals : [];

      const out: { title: string; behaviorStatement: string }[] = [];
      for (const g of goals) {
        throwIfAborted(signal);
        const title = typeof g.title === "string" ? g.title.trim() : "";
        const behavior =
          typeof g.behaviorStatement === "string" ? g.behaviorStatement.trim() : "";
        if (!title || !behavior) continue;
        const safeTitle = await sanitizeModelOutput(openai, title, "", signal);
        const safeBehavior = await sanitizeModelOutput(openai, behavior, "", signal);
        if (safeTitle && safeBehavior) {
          out.push({ title: safeTitle, behaviorStatement: safeBehavior });
        }
      }

      const sanitized = sanitizeGoalOptions(out, identityAnchor, 5);
      if (sanitized.length >= 3) {
        return { options: sanitized, source: "model" as const };
      }
      if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
      return { options: fallback, source: "fallback" as const };
    });
    return { ...bounded.value, deadlineExceeded: bounded.deadlineExceeded };
  } catch (err) {
    if (fallback.length === 0) throw new OnboardingGenerationUnavailableError();
    console.error("[onboarding-generation] goal OpenAI failed", err);
    return { options: fallback, source: "fallback", deadlineExceeded: deadlineWasExceeded(err) };
  }
}
