export function goalWinCountLabel(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) return null;
  return count === 1 ? "1 Goal Win" : `${count} Goal Wins`;
}
