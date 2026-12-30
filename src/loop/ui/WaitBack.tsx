import { useEffect, useState } from "react";
import type { PhoneView } from "../api";

/** Seconds so far, ticking each second while a phone is being waited for. */
function useWaited(since: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [since]);
  return since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
}

/** What to say about a phone that dropped while work needs it. */
export function waitText(p: Pick<PhoneView, "waitingBack">, secs: number): string {
  const w = p.waitingBack;
  if (!w) return "";
  return `手机断了，在等它回来 · 已等 ${secs} 秒（最多等 ${w.limitSec} 秒，回来后接着做）`;
}

/** The line for a card or a panel: nothing when the phone is fine. */
export function WaitBack({ phone, className = "", compact }: {
  phone?: Pick<PhoneView, "waitingBack"> | null; className?: string; compact?: boolean;
}) {
  const secs = useWaited(phone?.waitingBack?.since);
  if (!phone?.waitingBack) return null;
  const text = compact ? `等待重连 · 已等 ${secs} 秒，最多 ${phone.waitingBack.limitSec} 秒` : waitText(phone, secs);
  return <div className={`waitback ${className}`} role="status"><span className="pd or" aria-hidden />{text}</div>;
}
