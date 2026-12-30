import React from "react";

export type IconName =
  | "sound" | "soundOn"
  | "minimize" | "maximize" | "restore"
  | "mic" | "pin" | "popOut" | "moon" | "grip" | "send"
  | "browser" | "home" | "today" | "account" | "chat" | "apps" | "phone" | "settings" | "billing"
  | "model" | "skills" | "mcp" | "plugin" | "hook" | "mobile" | "devices" | "shield" | "update"
  | "plus" | "close" | "more" | "chevronDown" | "chevronUp" | "arrowRight" | "arrowLeft" | "refresh"
  | "trash" | "folder" | "panelLeft" | "panelRight" | "file" | "image" | "upload" | "download" | "edit" | "play" | "clock"
  | "qr" | "target" | "arrowDown" | "stop"
  | "database" | "spark" | "link" | "check" | "warning" | "search" | "info";

const paths: Record<IconName, React.ReactNode> = {
  get sound() { return I.sound; },
  get soundOn() { return I.soundOn; },
  mic: <><rect x="7" y="2" width="6" height="10" rx="3"/><path d="M4 9a6 6 0 0 0 12 0M10 15v3M7 18h6"/></>,
  pin: <path d="m9 3 8 8-2.8.2-3 3-.3 3.2-8.3-8.3 3.2-.3 3-3zM7 13l-5 5"/>,
  popOut: <path d="M8 4H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1v-4M10 10l7-7M12 3h5v5"/>,
  moon: <path d="M17 12.5A7.5 7.5 0 0 1 7.5 3 7.5 7.5 0 1 0 17 12.5Z"/>,
  grip: <path strokeWidth="2.6" d="M7 4h.01M13 4h.01M7 10h.01M13 10h.01M7 16h.01M13 16h.01"/>,
  send: <path d="M10 17V3m-6 6 6-6 6 6"/>,
  browser: <><rect x="2" y="3" width="16" height="14" rx="2" /><path d="M2 7h16M5 5h.2M8 5h.2" /></>,
  target: <><circle cx="10" cy="10" r="7.5"/><circle cx="10" cy="10" r="4"/><circle cx="10" cy="10" r="1" fill="currentColor"/></>,
  arrowDown: <path d="M10 3v13m-5.5-5.5L10 16l5.5-5.5"/>,
  stop: <rect x="4" y="4" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>,
  home: <><path d="M3 9.5 10 3l7 6.5V17a1 1 0 0 1-1 1h-4v-5H8v5H4a1 1 0 0 1-1-1z" /></>,
  today: <><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.8 1.8" /></>,
  account: <><circle cx="10" cy="6.5" r="3" /><path d="M3.5 17c.7-3 3-4.8 6.5-4.8s5.8 1.8 6.5 4.8" /></>,
  chat: <><path d="M3 5.5A2.5 2.5 0 0 1 5.5 3h9A2.5 2.5 0 0 1 17 5.5v5A2.5 2.5 0 0 1 14.5 13H9l-4.5 4v-4.2A2.5 2.5 0 0 1 3 10.5z" /><path d="M6.5 7.5h7M6.5 10h4" /></>,
  qr: <><path d="M2 7V3a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4M2 13v4a1 1 0 0 0 1 1h4m6 0h4a1 1 0 0 0 1-1v-4"/><path d="M5 5h3v3H5zm7 0h3v3h-3zM5 12h3v3H5zm7 0h3v3m-3 0h.1"/></>,
  apps: <><rect x="3" y="3" width="5.5" height="5.5" rx="1" /><rect x="11.5" y="3" width="5.5" height="5.5" rx="1" /><rect x="3" y="11.5" width="5.5" height="5.5" rx="1" /><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1" /></>,
  phone: <><rect x="5.5" y="2.5" width="9" height="15" rx="2" /><path d="M9 15h2" /></>,
  settings: <><circle cx="10" cy="10" r="2.5" /><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" /></>,
  billing: <><rect x="2.5" y="4" width="15" height="12" rx="2" /><path d="M2.5 8h15M6 12.5h3" /></>,
  model: <><rect x="3" y="3" width="14" height="14" rx="2" /><path d="M6.5 7h7M6.5 10h5M6.5 13h3" /></>,
  skills: <><path d="m10 2 1.8 5.8L17.5 10l-5.7 2.2L10 18l-1.8-5.8L2.5 10l5.7-2.2z" /></>,
  mcp: <><path d="M5 4.5h5v5H5zM10 10.5h5v5h-5z" /><path d="M10 7h2.5v3.5M7.5 9.5V13H10" /></>,
  plugin: <><path d="M7 3h6v4h4v6h-4v4H7v-4H3V7h4z" /></>,
  hook: <><path d="M5 4v5a5 5 0 0 0 10 0V4M7.5 4h-5M12.5 4h5M10 14v3" /></>,
  mobile: <><rect x="5.5" y="2.5" width="9" height="15" rx="2" /><path d="M8.5 5h3M9 15h2" /></>,
  devices: <><rect x="2.5" y="4" width="10" height="8" rx="1.5" /><path d="M5 15h5M7.5 12v3M15 7h2.5v9H15" /></>,
  shield: <><path d="M10 2.5 16 5v4.5c0 4-2.4 6.6-6 8-3.6-1.4-6-4-6-8V5z" /><path d="m7.3 10 1.8 1.8 3.7-4" /></>,
  update: <><path d="M16.5 8A7 7 0 0 0 4 5.5" /><path d="M4 2.8v3.5h3.5M3.5 12A7 7 0 0 0 16 14.5" /><path d="M16 17.2v-3.5h-3.5" /></>,
  plus: <><path d="M10 4v12M4 10h12" /></>,
  minimize: <path d="M4 10h12" />,
  maximize: <rect x="4" y="4" width="12" height="12" rx="1.5" />,
  restore: <><rect x="3.5" y="6.5" width="10" height="10" rx="1.25" /><path d="M6.5 6.5V5A1.5 1.5 0 0 1 8 3.5h7A1.5 1.5 0 0 1 16.5 5v7a1.5 1.5 0 0 1-1.5 1.5h-1.5" /></>,
  close: <><path d="m5 5 10 10M15 5 5 15" /></>,
  chevronDown: <path d="m5 7.5 5 5 5-5" />,
  more: <path strokeWidth="3" d="M4 10h.01M10 10h.01M16 10h.01" />,
  chevronUp: <path d="m5 12.5 5-5 5 5" />,
  arrowRight: <><path d="M3.5 10h12" /><path d="m11 5.5 4.5 4.5-4.5 4.5" /></>,
  arrowLeft: <><path d="M16.5 10h-12" /><path d="m9 5.5-4.5 4.5 4.5 4.5" /></>,
  refresh: <><path d="M16 7a6.5 6.5 0 0 0-11.3-.8" /><path d="M4.7 3.5v3.7h3.7M4 13a6.5 6.5 0 0 0 11.3.8" /><path d="M15.3 16.5v-3.7h-3.7" /></>,
  trash: <><path d="M4 6h12M8 6V4h4v2M6 6l.7 10h6.6L14 6M8.5 9v4M11.5 9v4" /></>,
  folder: <path d="M2.8 6.5A1.5 1.5 0 0 1 4.3 5h4l1.5 1.7h6.2a1.2 1.2 0 0 1 1.2 1.2v6.6a1.5 1.5 0 0 1-1.5 1.5H4.3a1.5 1.5 0 0 1-1.5-1.5z" />,
  panelLeft: <><rect x="2.5" y="3.5" width="15" height="13" rx="2" /><path d="M8 3.5v13" /></>,
  panelRight: <><rect x="2.5" y="3.5" width="15" height="13" rx="2" /><path d="M12 3.5v13" /></>,
  file: <><path d="M5 2.8h6l4 4V17H5z" /><path d="M11 2.8v4h4M7.5 10h5M7.5 13h5" /></>,
  image: <><rect x="3" y="3.5" width="14" height="13" rx="1.5" /><circle cx="7" cy="7.5" r="1" /><path d="m4.5 14 3.5-3.5 2.5 2 2-2 3 3" /></>,
  upload: <><path d="M10 13V3.5M6.5 7l3.5-3.5L13.5 7M4 12.5v3h12v-3" /></>,
  download: <><path d="M10 3.5V13M6.5 10l3.5 3.5 3.5-3.5M4 15.5h12" /></>,
  edit: <><path d="m4 13.5-.8 3.3 3.3-.8L15.5 7 13 4.5zM11.8 5.7l2.5 2.5" /></>,
  play: <path d="m7 4.5 8 5.5-8 5.5z" />,
  clock: <><circle cx="10" cy="10" r="7" /><path d="M10 6v4l2.5 1.5" /></>,
  database: <><ellipse cx="10" cy="5" rx="6" ry="2.5" /><path d="M4 5v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5M4 10v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-5" /></>,
  spark: <><path d="m10 2 1.5 6.5L18 10l-6.5 1.5L10 18l-1.5-6.5L2 10l6.5-1.5z" /></>,
  link: <><path d="M8.5 11.5 11.5 8.5M6.2 14.5l-1 1a3 3 0 0 1-4.2-4.2l3-3a3 3 0 0 1 4.2 0M13.8 5.5l1-1A3 3 0 1 1 19 8.7l-3 3a3 3 0 0 1-4.2 0" /></>,
  check: <path d="m4.5 10 3.4 3.4L15.5 6" />,
  warning: <><path d="m10 3 7 13H3z" /><path d="M10 7.5v4M10 13.5h.01" /></>,
  search: <><circle cx="8.5" cy="8.5" r="4.8" /><path d="m12 12 4 4" /></>,
  info: <><circle cx="10" cy="10" r="7" /><path d="M10 9v4M10 6.5h.01" /></>,
};

export function Icon({ name, size = 18, className = "" }: { name: IconName; size?: number; className?: string }) {
  return <svg className={`loop-icon ${className}`} width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

const legacyIconMap: Record<string, IconName> = {
  "◎": "account", "◧": "model", "✦": "skills", "◈": "mcp", "⬡": "plugin", "⚑": "hook", "▤": "mobile", "▣": "devices", "⊘": "shield", "↻": "update", "＋": "plus", "✕": "close", "×": "close", "⌄": "chevronDown", "⌃": "chevronUp", "→": "arrowRight", "←": "arrowLeft", "⇅": "upload", "⇩": "download", "⊖": "trash", "◆": "spark", "◇": "model", "▯": "phone", "⌁": "devices", "▶": "play", "⏱": "clock", "✎": "edit", "☰": "database", "¥": "billing"
};

export function IconGlyph({ value, size = 18 }: { value: string; size?: number }) {
  const direct = value in paths ? value as IconName : undefined;
  return <Icon name={direct ?? legacyIconMap[value] ?? "spark"} size={size} />;
}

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
