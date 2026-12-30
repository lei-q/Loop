import "./logo.css";

const labels = {
  idle: "空闲", observing: "正在关注任务", opportunity: "发现新机会",
  thinking: "正在思考", completed: "行动已完成", waiting: "等你决定",
};
export type LogoMood = keyof typeof labels;

/** Only live surfaces opt into motion. Historical messages keep the static mark. */
export function Logo({ size = 20, color = "currentColor", mood, face }: {
  size?: number; color?: string; mood?: LogoMood; face?: "calm" | "happy" | "concerned";
}) {
  const smile = face !== "concerned" && (face === "happy" || mood === "completed" || mood === "opportunity");
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" className="loop-mark"
      data-mood={mood} data-face={face} role={mood ? "img" : undefined}
      aria-label={mood ? "Loop · " + labels[mood] : undefined} aria-hidden={!mood}>
      <circle className="mark-outer" cx="10" cy="10" r="8.6" stroke={color} strokeWidth="1.2" strokeDasharray="1.2 1.6" />
      <circle className="mark-inner" cx="10" cy="10" r="4.8" stroke={color} strokeWidth="1.3" />
      {mood === "opportunity" && <circle className="mark-wave" cx="10" cy="10" r="9" strokeWidth=".9" />}
      {face && <g stroke={color} strokeWidth=".94" strokeLinecap="round">
        <path d={smile ? "M7.6 9.4q.7-1.1 1.4 0m2 0q.7-1.1 1.4 0" : "M8.35 8.8v.8m3.3-.8v.8"}/>
        <path d={face === "concerned" ? "M8.7 12q1.3-1.6 2.6 0" : smile ? "M8.4 11.3q1.6 2.2 3.2 0" : "M9 11.7q1 .65 2 0"}/>
      </g>}
      <g key={mood} className="mark-orbit"><circle className="mark-dot" cx="10" cy="5.2" r="1.7" /></g>
    </svg>
  );
}
