export function GoalObjectiveLine(props: {
  posture?: string | null;
  text?: string | null;
  className?: string;
}) {
  const text = props.text?.trim() ?? "";
  if (!text || (props.posture !== "established" && props.posture !== "achieved")) return null;
  return (
    <p className={props.className ?? "break-words text-sm text-stone-400"}>
      {props.posture === "achieved" ? (
        <span className="font-semibold text-[#FF892E]">Achieved · </span>
      ) : null}
      {text}
    </p>
  );
}
