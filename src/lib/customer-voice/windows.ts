/**
 * Current Customer Voice window for one known experience day.
 * Package B supplies the day. A missing day is not a window.
 * Missed earlier windows are not returned.
 */
export type CustomerVoiceKind = "private_feedback" | "member_story";

export type CustomerVoiceWindow = {
  milestoneKey: string;
  kind: CustomerVoiceKind;
};

export function customerVoiceWindow(
  experienceDay: number | null | undefined
): CustomerVoiceWindow | null {
  if (experienceDay == null || !Number.isInteger(experienceDay) || experienceDay < 5) {
    return null;
  }
  if (experienceDay <= 29) {
    return { milestoneKey: "early_private_feedback", kind: "private_feedback" };
  }
  if (experienceDay <= 89) {
    return { milestoneKey: "progress_story", kind: "member_story" };
  }
  if (experienceDay <= 179) {
    return { milestoneKey: "long_term_private", kind: "private_feedback" };
  }
  if (experienceDay <= 269) {
    return { milestoneKey: "success_story", kind: "member_story" };
  }
  if (experienceDay <= 364) {
    return { milestoneKey: "improvement_private", kind: "private_feedback" };
  }
  const block = Math.floor((experienceDay - 365) / 90);
  if (block % 2 === 0) {
    return { milestoneKey: `alternate_story_${block}`, kind: "member_story" };
  }
  return { milestoneKey: `alternate_private_${block}`, kind: "private_feedback" };
}
