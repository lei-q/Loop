import React, { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";

export interface DropItem {
  value: string;
  label: string;
  /** Small text after the label (e.g. 已填 Key). */
  tag?: string;
  /** Second line. */
  note?: string;
  group?: string;
}

/**
 * A select in Loop's own style (the native one looks foreign in the app): a field-like button
 * and a panel of options, grouped, with the chosen one marked. Arrow keys, Enter and Esc work.
 * Every select in Loop is one of these. `size="sm"` for rows of small buttons; the panel opens
 * upwards when there is no room below.
 */
export function Dropdown({ value, items, onChange, placeholder = "选择…", size, className = "", style, disabled, empty }: {
  value: string; items: DropItem[]; onChange: (v: string) => void; placeholder?: string;
  size?: "sm"; className?: string; style?: React.CSSProperties; disabled?: boolean;
  /** What the open panel says when there is nothing to pick (and why / what to do). */
  empty?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const [hi, setHi] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const cur = items.find((x) => x.value === value);
  useEffect(() => {
    if (!open) return;
    const r = box.current?.getBoundingClientRect();
    if (r) { const below = window.innerHeight - r.bottom; setUp(below < Math.min(320, items.length * 34 + 20) && r.top > below); }
    setHi(Math.max(0, items.findIndex((x) => x.value === value)));
    const off = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [open]);
  const pick = (v: string) => { onChange(v); setOpen(false); };
  const key = (e: React.KeyboardEvent) => {
    if (!open && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")) { e.preventDefault(); setOpen(true); return; }
    if (!open) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(items.length - 1, h + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); if (items[hi]) pick(items[hi].value); }
  };
  let lastGroup: string | undefined;
  return (
    <div className={`dd ${size ?? ""} ${open ? "open" : ""} ${up ? "up" : ""} ${className}`} ref={box} style={style}>
      <button type="button" className="dd-btn" disabled={disabled} onClick={() => setOpen(!open)} onKeyDown={key}>
        <span className="dd-cur">{cur ? <>{cur.label}{cur.tag && <span className="dd-tag">{cur.tag}</span>}</> : <span className="dim">{placeholder}</span>}</span>
        <span className="dd-car" aria-hidden><Icon name={open ? "chevronUp" : "chevronDown"} size={15} /></span>
      </button>
      {open && (
        <div className="dd-pop" role="listbox">
          {items.length === 0 && <div className="dd-empty">{empty ?? "没有可选的"}</div>}
          {items.map((x, i) => {
            const head = x.group && x.group !== lastGroup ? <div key={`g-${x.group}`} className="dd-grp">{x.group}</div> : null;
            lastGroup = x.group;
            return (
              <React.Fragment key={x.value}>
                {head}
                <div role="option" aria-selected={x.value === value} className={`dd-it ${x.value === value ? "on" : ""} ${i === hi ? "hi" : ""}`}
                  onMouseEnter={() => setHi(i)} onMouseDown={(e) => { e.preventDefault(); pick(x.value); }}>
                  <div className="dd-l"><span>{x.label}</span>{x.tag && <span className="dd-tag">{x.tag}</span>}</div>
                  {x.note && <div className="dd-n">{x.note}</div>}
                  {x.value === value && <span className="dd-ck" aria-hidden><Icon name="check" size={13}/></span>}
                </div>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
