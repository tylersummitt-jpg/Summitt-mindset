export function goalWinCountLabel(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) return null;
  return count === 1 ? "1 Goal Win" : `${count} Goal Wins`;
}

/** Same wording as Victory Room: zero is shown, and an unknown count stays blank. */
export function managementGoalWinCountLabel(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  return count === 1 ? "1 Goal Win" : `${count} Goal Wins`;
}

export type SavedGoalPresentation = {
  label: "Paused" | "Saved for Later" | "Saved" | "Completed" | "Earlier" | "Active";
  action: "Resume Coaching" | "Start Coaching" | "Coach this again" | "";
};

/**
 * Paused versus never coached, using only facts already stored.
 * A coaching end (ended_at) or an existing Goal Win shows the goal was coached.
 * Zero wins and no end shows it was saved and not yet coached.
 * A missing win count with no end does not invent either history.
 */
export function savedGoalPresentation(input: {
  status: string;
  endedAt: string | null;
  goalWinCount: number | null;
}): SavedGoalPresentation {
  if (input.status === "active") return { label: "Active", action: "" };
  if (input.status === "completed") return { label: "Completed", action: "Coach this again" };
  if (input.status !== "paused") return { label: "Earlier", action: "Coach this again" };

  const ended = typeof input.endedAt === "string" && input.endedAt.trim() !== "";
  const wins = input.goalWinCount;
  if (ended || (typeof wins === "number" && Number.isInteger(wins) && wins > 0)) {
    return { label: "Paused", action: "Resume Coaching" };
  }
  if (wins === 0 && !ended) return { label: "Saved for Later", action: "Start Coaching" };
  return { label: "Saved", action: "Coach this again" };
}
