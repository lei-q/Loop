import { useId, useRef } from "react";
import { ago, type ThreadFlag, type ThreadView } from "../api";
import { Icon } from "../ui/icons";
import { states } from "./threadList";

export function ThreadRow({ thread: t, current, unread, state, detail, flat, busy, open, change, remove }: {
  thread: ThreadView; current: boolean; unread: boolean; state?: keyof typeof states;
  detail: string; flat: boolean; busy: boolean; open: () => void;
  change: (flag: ThreadFlag) => void; remove: () => void;
}) {
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const time = ago(t.lastAt);
  const line = t.sub?.replace(/^(?::::post\s*(标题[：:]\s*)?|#{1,6}\s+)/,"").trim();
  const preview = detail || (line && line !== t.title ? line : time);
  return <div className={"th" + (current ? " on" : "")}>
    <button className="bx" title={[t.title, detail || line, time].filter(Boolean).join(" · ")}
      onClick={open} aria-current={current || undefined}>
      <span className="tt">
        {t.pinned && <span aria-label="已置顶" title="已置顶"><Icon name="pin" size={13}/></span>}
        {t.title}
      </span>
      <span className="ts">
        {state && <span className={"thread-status " + state}><Icon name={states[state][1]} size={13}/>{states[state][0]}</span>}
        <span>{flat ? time : preview}</span>
      </span>
    </button>
    {unread && <span className="ur" aria-label="有新回复"/>}
    <button className="ibtn thread-more" title="更多操作" aria-label={t.title + "的更多操作"}
      disabled={busy} popoverTarget={menuId} onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        const panel = menu.current!;
        panel.style.left = Math.min(rect.right + 4, window.innerWidth - 156) + "px";
        panel.style.top = Math.max(4, Math.min(rect.top, window.innerHeight - 130)) + "px";
      }}><Icon name="more" size={16}/></button>
    <div id={menuId} ref={menu} className="thread-menu" popover="auto"
      onClick={() => menu.current?.hidePopover()}>
      {!t.archived && <button onClick={() => change("pinned")}><Icon name="pin" size={15}/>{t.pinned ? "取消置顶" : "置顶"}</button>}
      <button onClick={() => change("archived")}><Icon name={t.archived ? "arrowLeft" : "folder"} size={15}/>{t.archived ? "取消归档" : "归档"}</button>
      <button className="thread-delete" onClick={remove}><Icon name="trash" size={15}/>删除话题</button>
    </div>
  </div>;
}
