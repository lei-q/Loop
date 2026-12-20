import { useEffect, useState } from "react";
import { type TodayView, loop } from "../api";
import { useChat } from "../pages/chatStore";
import { cycle } from "../cycle";
import "./cycle.css";

export function ChatWork({
  back,
  refresh,
  toast,
  data,
  disabled,
  spaces,
  open,
}: {
  spaces?: string[];
  open?: (id: string, tab: string) => void;
  back: (id: string) => void;
  refresh: () => void;
  toast: (message: string, err?: boolean) => void;
  data?: TodayView | null;
  disabled?: boolean;
}) {
  const st = useChat(),
    thread = st.sel;
  const [remote, set] = useState<TodayView>(),
    [busy, wait] = useState(false);
  const id = st.context?.key.startsWith("cycle:")
    ? st.context.key.slice(6)
    : sessionStorage.getItem("loop.link." + thread);
  useEffect(() => {
    if (data === undefined && !disabled)
      void loop
        .today()
        .then(set)
        .catch(() => {});
  }, [thread, data, disabled]);
  const w = (data ?? remote)?.cycle?.work.find((x) => x.id === id || (!!thread && x.threadId === thread));
  if (!w) return null;
  const last = (st.msgs[thread] || []).filter((x) => x.role === "loop").slice(-1)[0];
  const add = async (text: string) => {
    wait(true);
    try {
      const now = (await loop.today()).cycle?.work.find((x) => x.id === w.id);
      if (!now || now.state !== "waiting" || now.brief !== w.brief) throw Error("资料已更新，请返回创作核对");
      await cycle.act(now, "supply", { text: [w.brief, text.trim()].filter(Boolean).join("\n") });
      toast("已补充到原选题");
      refresh();
      back(w.id);
    } catch (e) {
      toast(String(e), true);
    } finally {
      wait(false);
    }
  };
  return (
    <div className="cycle cy-chat">
      <div className="cy-line">
        <button onClick={() => back(w.id)}>返回工作 · {w.title || w.topic}</button>
        {w.state === "approved" && spaces?.includes("broadcast") && (
          <button onClick={() => open?.("broadcast", "seed:" + w.id)}>多账号适配</button>
        )}
        {w.platform === "xhs" && spaces?.includes("ops") && (
          <button onClick={() => open?.("ops", "strategy")}>分析表现</button>
        )}
        {w.state === "waiting" && (
          <>
            <button
              disabled={disabled || busy || !st.draft.trim() || st.draft.startsWith("请结合这条工作")}
              onClick={() => add(st.draft)}
            >
              用输入框文字补充创作
            </button>
            {last && (
              <button disabled={disabled || busy} onClick={() => add(last.text)}>
                采用最近回复作为补充
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
