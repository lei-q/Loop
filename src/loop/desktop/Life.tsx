import { useId } from "react";
import type { Phase } from "./model";

// Nested, independently moving contours keep the same silhouette at icon
// and desktop sizes. The glow and orbit are driven by real work state.
export function Life({ phase, level = 0 }: { phase: Phase; level?: number }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      className="life"
      data-phase={phase}
      viewBox="0 0 100 100"
      aria-hidden="true"
      style={{ "--volume": Math.min(1, level) } as React.CSSProperties}
    >
      <defs>
        <radialGradient id={id + "halo"}>
          <stop stopColor="var(--life-ink)" stopOpacity=".55" />
          <stop offset=".7" stopColor="var(--life-ink)" stopOpacity=".18" />
          <stop offset="1" stopColor="var(--life-ink)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id + "core"} cx=".32" cy=".22" r=".85">
          <stop stopColor="var(--life-light)" />
          <stop offset=".38" stopColor="var(--life-ink)" />
          <stop offset=".88" stopColor="var(--life-deep)" />
          <stop offset="1" stopColor="var(--life-ink)" />
        </radialGradient>
        <linearGradient id={id + "thread"} x1="0" x2="1" y1="0" y2=".6">
          <stop stopColor="#fff" />
          <stop offset=".42" stopColor="var(--life-light)" />
          <stop offset="1" stopColor="var(--life-ink)" stopOpacity=".28" />
        </linearGradient>
      </defs>
      <g className="life-form">
        <circle cx="50" cy="50" r="50" fill={`url(#${id}halo)`} />
        <g fill="none" stroke="var(--life-ink)" className="life-waves">
          {[0, 1, 2].map((i) => (
            <circle key={i} cx="50" cy="50" r="28" style={{ animationDelay: i * -0.58 + "s" }} />
          ))}
        </g>
        <g className="life-shell">
          <circle cx="50" cy="50" r="30" fill={`url(#${id}core)`} stroke="var(--life-light)" strokeWidth=".7" />
          <g className="life-strands" fill="none" stroke={`url(#${id}thread)`}>
            {[0, 1, 2, 3, 4, 5, 6].map((i) => (
              <path
                key={i}
                transform={`rotate(${i * 19} 50 50)`}
                d="M13 49C14 22 42 15 64 21S93 42 82 64 54 84 32 77 12 60 13 49Z"
                strokeWidth={i % 3 === 0 ? 1.1 : 0.55}
              />
            ))}
          </g>
          <g className="life-satellites">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <circle
                key={i}
                transform={`rotate(${i * 45} 50 50)`}
                cx="50"
                cy={7 + (i % 3) * 1.4}
                r={i % 4 === 0 ? 2.15 : 0.8}
                fill="var(--life-ink)"
              />
            ))}
          </g>
          <path
            className="life-knot"
            d="M50 50C45 43 41 40 37 42 30 45 32 58 39 58 45 58 53 42 61 42 69 42 70 55 63 58 59 60 55 57 50 50"
            fill="none"
            stroke="#fff"
            strokeLinecap="round"
            strokeWidth="3.7"
          />
          <path
            className="life-done"
            fill="none"
            stroke="#fff"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
            d="m39 50 8 8 15-17"
          />
        </g>
      </g>
    </svg>
  );
}
