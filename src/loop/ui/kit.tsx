import React, { useEffect } from "react";
import { Icon, IconGlyph } from "./icons";

/** A switch. Reads as one control with a label for screen readers; the click doesn't reach the card behind it. */
export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled}
      className={`tg ${on ? "on" : ""}`} onClick={(e) => { e.stopPropagation(); onChange(!on); }} />
  );
}

/** A small label: where something came from, what it needs. */
export function Tag({ children, tone, title }: { children: React.ReactNode; tone?: "mint" | "orange" | "amber" | "red"; title?: string }) {
  return <span className={`ktag ${tone ?? ""}`} title={title}>{children}</span>;
}

/** Cards that fill the row: as many as fit, each at least `min` wide, so no empty strip on the right. */
export function CardGrid({ min = 280, children }: { min?: number; children: React.ReactNode }) {
  return <div className="cgrid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}>{children}</div>;
}

/** A panel that slides in from the right over the page: details of one card. Esc or a click outside closes it. */
export function Drawer({ icon, title, sub, onClose, foot, children, width = 480 }: {
  icon?: React.ReactNode; title: string; sub?: string; onClose: () => void; foot?: React.ReactNode; children: React.ReactNode; width?: number;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="kdr-veil" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="kdr" style={{ width }} role="dialog" aria-label={title}>
        <header className="kdr-h">
          {icon != null && <span className="kdr-ic">{typeof icon === "string" ? <IconGlyph value={icon} size={19} /> : icon}</span>}
          <div className="kdr-t"><h2>{title}</h2>{sub && <div className="sub">{sub}</div>}</div>
          <button className="btn gh sm" onClick={onClose} aria-label="关闭"><Icon name="close" size={17} /></button>
        </header>
        <div className="kdr-b">{children}</div>
        {foot && <footer className="kdr-f">{foot}</footer>}
      </aside>
    </div>
  );
}

/** A line of the page header: title, a short explanation, and the page's actions on the right. */
export function SectionHead({ title, sub, children }: { title: string; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="set-hd">
      <div className="set-ht"><h2>{title}</h2>{sub && <div className="sub">{sub}</div>}</div>
      {children && <div className="set-ha">{children}</div>}
    </div>
  );
}
