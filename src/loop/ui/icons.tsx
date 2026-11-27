import React from "react";

/**
 * Loop's line icons: 20×20 grid, 1.5 stroke, round caps — the same look as the takeover toolbar.
 * Every phone control (toolbar, 设备页 tools, 画中画) draws from here so they stay one family.
 */
export const I = {
  back: <path d="M9 5 4 10l5 5M4 10h9a4 4 0 0 1 0 8h-2" />,
  home: <path d="M3.5 9.5 10 4l6.5 5.5V16a1 1 0 0 1-1 1h-3.5v-4.5h-4V17H4.5a1 1 0 0 1-1-1z" />,
  recents: <><rect x="4" y="4" width="12" height="12" rx="2" /><path d="M7 8h6M7 12h4" /></>,
  volUp: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="M14 7.5a3.5 3.5 0 0 1 0 5M16.2 5.5a6.5 6.5 0 0 1 0 9" /></>,
  volDown: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="M14 8.5a2 2 0 0 1 0 3" /></>,
  power: <><path d="M10 3.5V10" /><path d="M6.2 5.8a5.5 5.5 0 1 0 7.6 0" /></>,
  kb: <><rect x="2.5" y="5.5" width="15" height="9" rx="1.6" /><path d="M5.5 8.5h1M8.5 8.5h1M11.5 8.5h1M14.5 8.5h0M6.5 11.5h7" /></>,
  /** 声音 off: a speaker and a small "×" — the phone keeps its own sound. */
  sound: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="m13.5 8 4 4M17.5 8l-4 4" /></>,
  /** 声音 on: a speaker with waves — playing on the computer. */
  soundOn: <><path d="M3.5 8h3l4-3.5v11L6.5 12h-3z" /><path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.8 5.3a6.6 6.6 0 0 1 0 9.4" /></>,
  files: <><path d="M6.5 15.5v-11M3.5 7.5l3-3 3 3" /><path d="M13.5 4.5v11M10.5 12.5l3 3 3-3" /></>,
  paste: <><rect x="4.5" y="4" width="11" height="13" rx="1.8" /><path d="M7.5 4V3.2c0-.4.3-.7.7-.7h3.6c.4 0 .7.3.7.7V4" /><path d="M10 8v5.5M7.8 11.3 10 13.5l2.2-2.2" /></>,
  copy: <><rect x="7" y="7" width="9.5" height="9.5" rx="1.8" /><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5h-6A1.5 1.5 0 0 0 4 5v6A1.5 1.5 0 0 0 5.5 12.5H7" /></>,
  reboot: <><path d="M15.5 10a5.5 5.5 0 1 1-1.8-4.1" /><path d="M15.8 3.5v3.2h-3.2" /></>,
  hand: <path d="M7 10.5V5a1.2 1.2 0 0 1 2.4 0v4.5M9.4 9V3.8a1.2 1.2 0 0 1 2.4 0V9M11.8 9V4.8a1.2 1.2 0 0 1 2.4 0v6.4c0 3.2-2 5.3-4.8 5.3-2 0-3.2-1-4.3-2.8L3.6 11a1.2 1.2 0 0 1 2-1.3L7 11.5" />,
  record: <><circle cx="10" cy="10" r="6.5" /><circle cx="10" cy="10" r="2.6" fill="currentColor" stroke="none" /></>,
  close: <path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />,
  expand: <path d="M11.5 4.5h4v4M8.5 15.5h-4v-4M15.5 4.5 11 9M4.5 15.5 9 11" />,
  shrink: <path d="M15.5 8.5h-4v-4M4.5 11.5h4v4M11.5 8.5 16 4M8.5 11.5 4 16" />,
};

export function Ico({ d, size = 18 }: { d: React.ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {d}
    </svg>
  );
}

/** One cell of a `.tools` strip: line icon over a short label; the long explanation is the tooltip. */
export function ToolBtn({ icon, label, title, onClick, on, disabled, tone }: {
  icon: React.ReactNode; label: string; title: string; onClick: () => void;
  on?: boolean; disabled?: boolean; tone?: "danger";
}) {
  return (
    <button type="button" className={`tool ${on ? "on" : ""} ${tone ?? ""}`} title={title} disabled={disabled}
      onMouseDown={(e) => e.preventDefault()} onClick={onClick}>
      <Ico d={icon} />
      <span>{label}</span>
    </button>
  );
}
