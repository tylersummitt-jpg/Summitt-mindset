import { CUSTOMER_VOICE_CONSENT_VERSION } from "./feedback-contract";

export const WEBSITE_PERMISSION_LABEL =
  "You may share my story on the Summitt Mindset website.";
export const MARKETING_PERMISSION_LABEL =
  "You may use my story in Summitt Mindset marketing and advertising.";
export const PERMISSION_OPTIONAL_NOTE =
  "Permission is optional. If you leave both unchecked, this stays private.";
export const REVIEW_BEFORE_PUBLIC_NOTE =
  "We'll review your story before using it publicly. It is not published automatically.";
export const WITHDRAWAL_LIMIT_NOTE =
  "Withdrawing permission stops future use of this story. It cannot recall marketing that was already distributed, or copies someone else already has.";

/** Member-facing sentences for the stored consent version. */
export const STORY_CONSENT_VERSION = CUSTOMER_VOICE_CONSENT_VERSION;

const PROGRESS_QUESTION = "What has Summitt Mindset helped you accomplish?";
const CONSTRUCTIVE_QUESTION =
  "What's one thing we could do to make Summitt Mindset more valuable to you?";
const CHANGE_QUESTION = "What has changed in your life since joining Summitt Mindset?";
const PROUD_QUESTION = "What progress are you most proud of since becoming a member?";
const VALUABLE_QUESTION = "What do you find most valuable about Summitt Mindset?";
const BETTER_QUESTION = "What's one thing we could do better?";
const IMPROVEMENT_QUESTION =
  "What's one thing that would make your membership even more valuable?";

export type InvitationFlow = "early" | "long_term" | "improvement" | "progress" | "story";

export type InvitationPrompt = {
  heading: string;
  invitation: string;
  primaryLabel: string;
  flow: InvitationFlow;
  storyQuestion: string;
};

export function invitationPrompt(milestoneKey: string, kind: string): InvitationPrompt | null {
  if (kind === "private_feedback") {
    if (milestoneKey === "early_private_feedback") {
      return {
        heading: "How's your experience been so far?",
        invitation: "How has your experience with Summitt Mindset been so far?",
        primaryLabel: "Share feedback",
        flow: "early",
        storyQuestion: "",
      };
    }
    if (milestoneKey === "long_term_private") {
      return {
        heading: "Help us get better.",
        invitation: VALUABLE_QUESTION,
        primaryLabel: "Share feedback",
        flow: "long_term",
        storyQuestion: "",
      };
    }
    if (
      milestoneKey === "improvement_private" ||
      milestoneKey.startsWith("alternate_private_")
    ) {
      return {
        heading: IMPROVEMENT_QUESTION,
        invitation: "This stays private.",
        primaryLabel: "Share feedback",
        flow: "improvement",
        storyQuestion: "",
      };
    }
    return null;
  }
  if (kind !== "member_story") return null;
  if (milestoneKey === "progress_story") {
    return {
      heading: "Are we making a difference?",
      invitation: "Has Summitt Mindset helped you make progress toward something important to you?",
      primaryLabel: "Answer",
      flow: "progress",
      storyQuestion: PROGRESS_QUESTION,
    };
  }
  if (milestoneKey === "success_story") {
    return {
      heading: "We'd love to hear your story.",
      invitation: CHANGE_QUESTION,
      primaryLabel: "Share your story",
      flow: "story",
      storyQuestion: CHANGE_QUESTION,
    };
  }
  if (milestoneKey.startsWith("alternate_story_")) {
    return {
      heading: "We'd love to hear your story.",
      invitation: PROUD_QUESTION,
      primaryLabel: "Share your story",
      flow: "story",
      storyQuestion: PROUD_QUESTION,
    };
  }
  return null;
}

export const PRIVATE_QUESTIONS = {
  early: "What's one thing we could do to make Summitt Mindset more helpful?",
  valuable: VALUABLE_QUESTION,
  better: BETTER_QUESTION,
  improvement: IMPROVEMENT_QUESTION,
  constructive: CONSTRUCTIVE_QUESTION,
  voluntary: "Tell us what we could do better.",
  storyInvite: "Tell us how Summitt Mindset has impacted your life.",
};
