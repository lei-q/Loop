import React, { useEffect } from "react";
import { Icon, IconGlyph } from "./icons";

/** Centered sheet (UI_SPEC §5): header with icon, scrolling body, footer with actions. Esc closes. */
export function Sheet({ icon, title, sub, width = 820, onClose, closeOnBackdrop = true, foot, children }: {
  closeOnBackdrop?: boolean;
  icon: React.ReactNode; title: string; sub?: string; width?: number; onClose: () => void; foot?: React.ReactNode; children: React.ReactNode;
}) {
  const node=React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if(e.key!=="Escape"||e.defaultPrevented||document.querySelector("dialog[open],.apv"))return;
      const stack=document.querySelectorAll(".sheet2");
      if(node.current!==stack[stack.length-1])return;
      e.preventDefault();onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div ref={node} className="sheet2" onMouseDown={(e) => closeOnBackdrop && e.target === e.currentTarget && onClose()}>
      <div className="sbox" style={{ width }}>
        <div className="shd">
          <span className="sic">{typeof icon === "string" ? <IconGlyph value={icon} size={19} /> : icon}</span>
          <div><h2>{title}</h2>{sub && <div className="sub">{sub}</div>}</div>
          <button className="btn gh sm x" onClick={onClose} aria-label="关闭"><Icon name="close" size={17} /></button>
        </div>
        <div className="sbd">{children}</div>
        {foot && <div className="sft">{foot}</div>}
      </div>
    </div>
  );
}
