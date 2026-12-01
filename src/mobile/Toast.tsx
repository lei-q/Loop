import { useCallback, useEffect, useRef, useState } from "react";

export function useToast() {
  const [t, setT] = useState<{ msg: string; err?: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = useCallback((msg: string, err?: boolean) => {
    setT({ msg, err });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setT(null), err ? 5000 : 2500);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { t, show };
}

export function Toast({ t }: { t: { msg: string; err?: boolean } | null }) {
  return t ? <div className={`m-toast ${t.err ? "err" : ""}`} role="status">{t.msg}</div> : null;
}

/** What the computer's refusals mean, in words. */
export function words(e: unknown): string {
  const s = String(e);
  if (s.includes("host-offline")) return "电脑不在线";
  if (s.includes("host-only")) return "这件事要在电脑上做";
  if (s.includes("unavailable")) return "手机上还不能做这件事";
  if (s.includes("confirm-invalid") || s.includes("not confirmed")) return "没有通过确认";
  if (s.includes("unknown-device")) return "电脑不认识这部手机了，请重新配对";
  if (s.includes("held-by") || s.includes("正在接管")) return s.replace(/^Error: /, "");
  return s.replace(/^Error: /, "");
}
